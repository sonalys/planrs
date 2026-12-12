//! The checker's reader: a recursive-descent parser for the Rhai subset the
//! DSL types.
//!
//! ```text
//! expr     := or
//! or       := and ("||" and)*
//! and      := equality ("&&" equality)*
//! equality := compare (("==" | "!=") compare)*
//! compare  := sum (("<" | "<=" | ">" | ">=") sum)*
//! sum      := product (("+" | "-") product)*
//! product  := unary (("*" | "/") unary)*
//! unary    := ("!" | "-") unary | postfix
//! postfix  := primary ("." NAME ("(" args? ")")?)*
//! primary  := NUMBER | STRING | TEMPLATE | "true" | "false" | "()" | NAME
//!           | NAME "(" args? ")" | "(" expr ")" | "[" args? "]" | if
//!           | "#{" (KEY ":" expr ("," KEY ":" expr)* ","?)? "}"
//! TEMPLATE := "`" (TEXT | "${" expr "}")* "`"
//! if       := "if" expr "{" expr "}" ("else" (if | "{" expr "}"))?
//! KEY      := NAME | STRING
//! ```
//!
//! with `??` between the orderings and the sums. The precedences are
//! Rhai's own (`Token::precedence` in Rhai 1.27: `||` 30, `&&` 60, `==`
//! `!=` 90, the orderings 130, `??` 135, `+` `-` 150, `*` `/` 180, every one
//! binding to the left), and Rhai reads a unary operator, then the postfix
//! chain, before any binary one; an `if` is a primary expression (Rhai's
//! `parse_primary`), its blocks here one expression each. So the checker and
//! the engine group an expression the same way. Anything else Rhai reads
//! (`in`, `%`, indexing, `switch`, closures, statements, ...) is not read
//! here.

use super::tokens::{Tok, Token, tokenize};

/// How deeply an expression may nest before the checker stops reading it;
/// the engine refuses far less (`MAX_EXPRESSION_DEPTH`).
const MAX_DEPTH: usize = 128;

/// Rhai's keywords and the words it keeps for itself: an expression that
/// names one is not read.
const KEYWORDS: &[&str] = &[
    "true",
    "false",
    "let",
    "const",
    "if",
    "else",
    "switch",
    "do",
    "while",
    "until",
    "loop",
    "for",
    "in",
    "return",
    "throw",
    "try",
    "catch",
    "break",
    "continue",
    "fn",
    "private",
    "import",
    "export",
    "as",
    "global",
    "this",
    "Fn",
    "call",
    "curry",
    "type_of",
    "print",
    "debug",
    "eval",
    "is_def_var",
    "is_def_fn",
    "is_shared",
    "var",
    "static",
    "shared",
    "with",
    "is",
    "goto",
    "exit",
    "match",
    "case",
    "public",
    "protected",
    "new",
    "use",
    "module",
    "package",
    "super",
    "spawn",
    "thread",
    "go",
    "sync",
    "async",
    "await",
    "yield",
    "default",
    "void",
];

/// A name and where it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Ident {
    pub(crate) text: String,
    pub(super) from: usize,
    pub(super) to: usize,
}

/// An expression and where it is, in UTF-16 code units.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Expr {
    pub(crate) kind: Kind,
    pub(super) from: usize,
    pub(super) to: usize,
    depth: usize,
    pub(crate) nodes: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Kind {
    Int(i64),
    Float(f64),
    Str(String),
    /// A template with `${…}` in it (DR-0070): the expression of each
    /// `${…}` and the surrounding literal text segments, in order.
    Template {
        items: Vec<Expr>,
        literals: Vec<String>,
    },
    Bool(bool),
    /// `()`.
    Unit,
    Name(Ident),
    List(Vec<Expr>),
    /// `#{ key: value, ... }`: each key with where it is written.
    Map(Vec<(Ident, Expr)>),
    /// `receiver.field`.
    Field {
        receiver: Box<Expr>,
        field: Ident,
    },
    /// `function(args)`, or `args[0].function(args[1..])` when `method`.
    Call {
        function: Ident,
        args: Vec<Expr>,
        method: bool,
    },
    Binary {
        op: &'static str,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    Unary {
        op: &'static str,
        operand: Box<Expr>,
    },
    /// `|a, b| body`: a function written as what a list function is given
    /// (DR-0065).
    Lambda {
        params: Vec<Ident>,
        body: Box<Expr>,
    },
    /// `if condition { then } else { otherwise }`; `otherwise` is another
    /// `if` for `else if`.
    If {
        condition: Box<Expr>,
        then: Box<Expr>,
        otherwise: Option<Box<Expr>>,
    },
}

impl Expr {
    /// `None` when the expression nests too deeply.
    fn new(kind: Kind, from: usize, to: usize) -> Option<Self> {
        let (children_depth, children_nodes) = match &kind {
            Kind::Field { receiver, .. } => (receiver.depth, receiver.nodes),
            Kind::Call { args: items, .. } | Kind::List(items) | Kind::Template { items, .. } => (
                items
                    .iter()
                    .map(|item| item.depth)
                    .max()
                    .unwrap_or_default(),
                items
                    .iter()
                    .map(|item| item.nodes)
                    .fold(0_usize, usize::saturating_add),
            ),
            Kind::Map(entries) => (
                entries
                    .iter()
                    .map(|(_, value)| value.depth)
                    .max()
                    .unwrap_or_default(),
                entries
                    .iter()
                    .map(|(_, value)| value.nodes)
                    .fold(0_usize, usize::saturating_add),
            ),
            Kind::Binary { left, right, .. } => (
                left.depth.max(right.depth),
                left.nodes.saturating_add(right.nodes),
            ),
            Kind::Unary { operand, .. } => (operand.depth, operand.nodes),
            Kind::Lambda { body, .. } => (body.depth, body.nodes),
            Kind::If {
                condition,
                then,
                otherwise,
            } => (
                condition
                    .depth
                    .max(then.depth)
                    .max(otherwise.as_ref().map_or(0, |otherwise| otherwise.depth)),
                condition
                    .nodes
                    .saturating_add(then.nodes)
                    .saturating_add(otherwise.as_ref().map_or(0, |otherwise| otherwise.nodes)),
            ),
            _ => (0, 0),
        };
        let depth = children_depth + 1;
        let nodes = children_nodes.saturating_add(1);
        (depth <= MAX_DEPTH).then_some(Self {
            kind,
            from,
            to,
            depth,
            nodes,
        })
    }
}

/// The expression `text` holds, or `None` when the checker does not read
/// it.
/// The list a For each goes through (DR-0065): the name `expression` is,
/// or the name what `filter` keeps starts from (`tasks.filter(|t| …)`, the
/// method form only), each filter given a lambda written there; none for
/// anything else (a `map` gives values, not the list's items).
#[must_use]
pub fn filtered_list(expression: &str) -> Option<String> {
    let mut expr = parse(expression)?;
    loop {
        match expr.kind {
            Kind::Name(name) => return Some(name.text),
            Kind::Call {
                function,
                args,
                method: true,
            } if function.text == "filter"
                && args.len() == 2
                && matches!(args[1].kind, Kind::Lambda { .. }) =>
            {
                expr = args.into_iter().next()?;
            }
            _ => return None,
        }
    }
}

pub(crate) fn parse(text: &str) -> Option<Expr> {
    let mut parser = Parser {
        tokens: tokenize(text)?,
        at: 0,
    };
    let expr = parser.binary(0, 0)?;
    (parser.at == parser.tokens.len()).then_some(expr)
}

/// Rhai's precedence of a binary operator the DSL reads.
fn precedence(op: &str) -> Option<u8> {
    Some(match op {
        "||" => 30,
        "&&" => 60,
        "==" | "!=" => 90,
        "<" | "<=" | ">" | ">=" => 130,
        "??" => 135,
        "+" | "-" => 150,
        "*" | "/" => 180,
        _ => return None,
    })
}

struct Parser {
    tokens: Vec<Token>,
    at: usize,
}

impl Parser {
    fn peek_symbol(&self) -> Option<&'static str> {
        match self.tokens.get(self.at)?.tok {
            Tok::Sym(symbol) => Some(symbol),
            _ => None,
        }
    }

    fn next(&mut self) -> Option<Token> {
        let token = self.tokens.get(self.at)?.clone();
        self.at += 1;
        Some(token)
    }

    /// Takes `symbol` when it is next, giving where it ends.
    fn eat(&mut self, symbol: &str) -> Option<usize> {
        let token = self.tokens.get(self.at)?;
        if !matches!(token.tok, Tok::Sym(found) if found == symbol) {
            return None;
        }
        self.at += 1;
        Some(token.to)
    }

    fn binary(&mut self, min: u8, depth: usize) -> Option<Expr> {
        if depth > MAX_DEPTH {
            return None;
        }
        let mut left = self.unary(depth + 1)?;
        while let Some(op) = self.peek_symbol() {
            let Some(precedence) = precedence(op) else {
                break;
            };
            if precedence < min {
                break;
            }
            self.at += 1;
            let right = self.binary(precedence + 1, depth + 1)?;
            let (from, to) = (left.from, right.to);
            left = Expr::new(
                Kind::Binary {
                    op,
                    left: Box::new(left),
                    right: Box::new(right),
                },
                from,
                to,
            )?;
        }
        Some(left)
    }

    fn unary(&mut self, depth: usize) -> Option<Expr> {
        if depth > MAX_DEPTH {
            return None;
        }
        match self.peek_symbol() {
            Some(op @ ("!" | "-")) => {
                let from = self.next()?.from;
                let operand = self.unary(depth + 1)?;
                let to = operand.to;
                Expr::new(
                    Kind::Unary {
                        op,
                        operand: Box::new(operand),
                    },
                    from,
                    to,
                )
            }
            _ => self.postfix(depth + 1),
        }
    }

    fn postfix(&mut self, depth: usize) -> Option<Expr> {
        let mut expr = self.primary(depth)?;
        while self.eat(".").is_some() {
            let Token {
                tok: Tok::Name(name),
                from,
                to,
            } = self.next()?
            else {
                return None;
            };
            let field = Ident {
                text: name,
                from,
                to,
            };
            let from = expr.from;
            expr = if self.eat("(").is_some() {
                let (mut args, to) = self.args(")", depth)?;
                args.insert(0, expr);
                Expr::new(
                    Kind::Call {
                        function: field,
                        args,
                        method: true,
                    },
                    from,
                    to,
                )?
            } else {
                Expr::new(
                    Kind::Field {
                        receiver: Box::new(expr),
                        field,
                    },
                    from,
                    to,
                )?
            };
        }
        Some(expr)
    }

    fn primary(&mut self, depth: usize) -> Option<Expr> {
        let Token { tok, from, to } = self.next()?;
        match tok {
            Tok::Int(value) => Expr::new(Kind::Int(value), from, to),
            Tok::Float(value) => Expr::new(Kind::Float(value), from, to),
            Tok::Str(value) => Expr::new(Kind::Str(value), from, to),
            Tok::Template { parts, literals } => {
                let mut items = Vec::with_capacity(parts.len());
                for part in parts {
                    let mut inner = Self {
                        tokens: part.tokens,
                        at: 0,
                    };
                    let item = inner.binary(0, depth + 1)?;
                    if inner.at != inner.tokens.len() {
                        return None;
                    }
                    items.push(item);
                }
                Expr::new(Kind::Template { items, literals }, from, to)
            }
            Tok::Name(name) if name == "true" || name == "false" => {
                Expr::new(Kind::Bool(name == "true"), from, to)
            }
            Tok::Name(name) if name == "if" => self.if_else(from, depth),
            Tok::Name(name) if KEYWORDS.contains(&name.as_str()) => None,
            Tok::Name(name) => {
                let ident = Ident {
                    text: name,
                    from,
                    to,
                };
                if self.eat("(").is_some() {
                    let (args, end) = self.args(")", depth)?;
                    Expr::new(
                        Kind::Call {
                            function: ident,
                            args,
                            method: false,
                        },
                        from,
                        end,
                    )
                } else {
                    Expr::new(Kind::Name(ident), from, to)
                }
            }
            Tok::Sym("(") => {
                if let Some(end) = self.eat(")") {
                    return Expr::new(Kind::Unit, from, end);
                }
                let inner = self.binary(0, depth + 1)?;
                let end = self.eat(")")?;
                // The brackets are part of what the expression covers.
                Some(Expr {
                    from,
                    to: end,
                    ..inner
                })
            }
            Tok::Sym("[") => {
                let (items, end) = self.args("]", depth)?;
                Expr::new(Kind::List(items), from, end)
            }
            Tok::Sym("#{") => {
                let (entries, end) = self.entries(depth)?;
                Expr::new(Kind::Map(entries), from, end)
            }
            // A lambda: `||`, or `|` and names to the next `|`.
            Tok::Sym(bar @ ("|" | "||")) => {
                let mut params = Vec::new();
                if bar == "|" {
                    loop {
                        let Token {
                            tok: Tok::Name(text),
                            from,
                            to,
                        } = self.next()?
                        else {
                            return None;
                        };
                        params.push(Ident { text, from, to });
                        if self.eat("|").is_some() {
                            break;
                        }
                        self.eat(",")?;
                    }
                }
                let body = self.binary(0, depth + 1)?;
                let to = body.to;
                Expr::new(
                    Kind::Lambda {
                        params,
                        body: Box::new(body),
                    },
                    from,
                    to,
                )
            }
            Tok::Sym(_) => None,
        }
    }

    /// The entries of an object literal after its `#{`, a trailing comma
    /// allowed, and where its `}` ends.
    fn entries(&mut self, depth: usize) -> Option<(Vec<(Ident, Expr)>, usize)> {
        let mut entries = Vec::new();
        loop {
            if let Some(end) = self.eat("}") {
                return Some((entries, end));
            }
            let key = match self.next()? {
                Token {
                    tok: Tok::Name(text) | Tok::Str(text),
                    from,
                    to,
                } => Ident { text, from, to },
                _ => return None,
            };
            self.eat(":")?;
            entries.push((key, self.binary(0, depth + 1)?));
            if let Some(end) = self.eat("}") {
                return Some((entries, end));
            }
            self.eat(",")?;
        }
    }

    /// The rest of an `if` expression whose `if` starts at `from`.
    fn if_else(&mut self, from: usize, depth: usize) -> Option<Expr> {
        if depth > MAX_DEPTH {
            return None;
        }
        let condition = self.binary(0, depth + 1)?;
        let (then, mut to) = self.block(depth)?;
        let otherwise = if self.eat_name("else") {
            let otherwise = match self.tokens.get(self.at) {
                Some(Token {
                    tok: Tok::Name(name),
                    from,
                    ..
                }) if name == "if" => {
                    let from = *from;
                    self.at += 1;
                    self.if_else(from, depth + 1)?
                }
                _ => self.block(depth)?.0,
            };
            to = otherwise.to;
            Some(Box::new(otherwise))
        } else {
            None
        };
        Expr::new(
            Kind::If {
                condition: Box::new(condition),
                then: Box::new(then),
                otherwise,
            },
            from,
            to,
        )
    }

    /// `{ expr }`, and where it ends; the expression's span covers the
    /// braces.
    fn block(&mut self, depth: usize) -> Option<(Expr, usize)> {
        let from = self.tokens.get(self.at)?.from;
        self.eat("{")?;
        let inner = self.binary(0, depth + 1)?;
        let to = self.eat("}")?;
        Some((Expr { from, to, ..inner }, to))
    }

    /// Takes the name `name` when it is next.
    fn eat_name(&mut self, name: &str) -> bool {
        let found = matches!(
            self.tokens.get(self.at),
            Some(Token { tok: Tok::Name(next), .. }) if next == name
        );
        if found {
            self.at += 1;
        }
        found
    }

    /// Expressions separated by commas up to `close` (a trailing comma
    /// allowed), and where `close` ends.
    fn args(&mut self, close: &str, depth: usize) -> Option<(Vec<Expr>, usize)> {
        let mut args = Vec::new();
        loop {
            if let Some(end) = self.eat(close) {
                return Some((args, end));
            }
            args.push(self.binary(0, depth + 1)?);
            if let Some(end) = self.eat(close) {
                return Some((args, end));
            }
            self.eat(",")?;
        }
    }
}

/// Builds a spanless identifier for synthetic AST comparison (`FR-AUTO-299`).
pub(crate) fn synthetic_ident(text: impl Into<String>) -> Ident {
    Ident {
        text: text.into(),
        from: 0,
        to: 0,
    }
}

/// Builds a spanless [`Expr`] bounded by `MAX_DEPTH` (`FR-AUTO-299`).
pub(crate) fn synthetic_expr(kind: Kind) -> Option<Expr> {
    Expr::new(kind, 0, 0)
}

/// Compares two parsed expressions for exact semantic AST equality, ignoring
/// source byte/UTF-16 offsets and redundant grouping parentheses (`FR-AUTO-299`).
pub(crate) fn expr_structurally_equal(left: &Expr, right: &Expr) -> bool {
    match (&left.kind, &right.kind) {
        (Kind::Int(a), Kind::Int(b)) => a == b,
        (Kind::Float(a), Kind::Float(b)) => a.to_bits() == b.to_bits(),
        (Kind::Str(a), Kind::Str(b)) => a == b,
        (
            Kind::Template {
                items: a_items,
                literals: a_lits,
            },
            Kind::Template {
                items: b_items,
                literals: b_lits,
            },
        ) => {
            a_lits == b_lits
                && a_items.len() == b_items.len()
                && a_items
                    .iter()
                    .zip(b_items.iter())
                    .all(|(a, b)| expr_structurally_equal(a, b))
        }
        (Kind::Bool(a), Kind::Bool(b)) => a == b,
        (Kind::Unit, Kind::Unit) => true,
        (Kind::Name(a), Kind::Name(b)) => a.text == b.text,
        (Kind::List(a), Kind::List(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b.iter())
                    .all(|(x, y)| expr_structurally_equal(x, y))
        }
        (Kind::Map(a), Kind::Map(b)) => {
            a.len() == b.len()
                && a.iter().zip(b.iter()).all(|((ak, av), (bk, bv))| {
                    ak.text == bk.text && expr_structurally_equal(av, bv)
                })
        }
        (
            Kind::Field {
                receiver: ar,
                field: af,
            },
            Kind::Field {
                receiver: br,
                field: bf,
            },
        ) => af.text == bf.text && expr_structurally_equal(ar, br),
        (
            Kind::Call {
                function: af,
                args: aa,
                method: am,
            },
            Kind::Call {
                function: bf,
                args: ba,
                method: bm,
            },
        ) => {
            am == bm
                && af.text == bf.text
                && aa.len() == ba.len()
                && aa
                    .iter()
                    .zip(ba.iter())
                    .all(|(x, y)| expr_structurally_equal(x, y))
        }
        (
            Kind::Binary {
                op: aop,
                left: al,
                right: ar,
            },
            Kind::Binary {
                op: bop,
                left: bl,
                right: br,
            },
        ) => aop == bop && expr_structurally_equal(al, bl) && expr_structurally_equal(ar, br),
        (
            Kind::Unary {
                op: aop,
                operand: ax,
            },
            Kind::Unary {
                op: bop,
                operand: bx,
            },
        ) => aop == bop && expr_structurally_equal(ax, bx),
        (
            Kind::Lambda {
                params: ap,
                body: ab,
            },
            Kind::Lambda {
                params: bp,
                body: bb,
            },
        ) => {
            ap.len() == bp.len()
                && ap.iter().zip(bp.iter()).all(|(x, y)| x.text == y.text)
                && expr_structurally_equal(ab, bb)
        }
        (
            Kind::If {
                condition: ac,
                then: at,
                otherwise: ao,
            },
            Kind::If {
                condition: bc,
                then: bt,
                otherwise: bo,
            },
        ) => {
            expr_structurally_equal(ac, bc)
                && expr_structurally_equal(at, bt)
                && match (ao, bo) {
                    (Some(a), Some(b)) => expr_structurally_equal(a, b),
                    (None, None) => true,
                    _ => false,
                }
        }
        _ => false,
    }
}

/// Returns whether `expr` contains a free (unshadowed by inner lambdas)
/// identifier reference to `name`.
pub(crate) fn expr_has_free_var(expr: &Expr, name: &str) -> bool {
    match &expr.kind {
        Kind::Name(ident) => ident.text == name,
        Kind::Int(_) | Kind::Float(_) | Kind::Str(_) | Kind::Bool(_) | Kind::Unit => false,
        Kind::Template { items, .. } | Kind::List(items) | Kind::Call { args: items, .. } => {
            items.iter().any(|item| expr_has_free_var(item, name))
        }
        Kind::Map(entries) => entries.iter().any(|(_, v)| expr_has_free_var(v, name)),
        Kind::Field { receiver, .. } => expr_has_free_var(receiver, name),
        Kind::Binary { left, right, .. } => {
            expr_has_free_var(left, name) || expr_has_free_var(right, name)
        }
        Kind::Unary { operand, .. } => expr_has_free_var(operand, name),
        Kind::Lambda { params, body } => {
            if params.iter().any(|p| p.text == name) {
                false
            } else {
                expr_has_free_var(body, name)
            }
        }
        Kind::If {
            condition,
            then,
            otherwise,
        } => {
            expr_has_free_var(condition, name)
                || expr_has_free_var(then, name)
                || otherwise
                    .as_ref()
                    .is_some_and(|other| expr_has_free_var(other, name))
        }
    }
}

/// Substitutes identifier references listed in `subs` inside `expr`, respecting
/// lambda parameter shadowing, rejecting variable capture, recording every
/// substituted key in `used`, and enforcing a strict total AST-node budget
/// (`FR-AUTO-299`, `NFR-AUTO-002`).
pub(crate) fn substitute_expr(
    expr: &Expr,
    subs: &std::collections::BTreeMap<String, std::rc::Rc<Expr>>,
    used: &mut std::collections::BTreeSet<String>,
    budget: &mut usize,
) -> Option<Expr> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    match &expr.kind {
        Kind::Int(_) | Kind::Float(_) | Kind::Str(_) | Kind::Bool(_) | Kind::Unit => {
            Some(expr.clone())
        }
        Kind::Name(ident) => {
            if let Some(replacement) = subs.get(&ident.text) {
                let extra = replacement.nodes.saturating_sub(1);
                if *budget < extra {
                    return None;
                }
                *budget -= extra;
                used.insert(ident.text.clone());
                Some((**replacement).clone())
            } else {
                Some(expr.clone())
            }
        }
        Kind::Template { items, literals } => {
            let mut next = Vec::with_capacity(items.len());
            for item in items {
                next.push(substitute_expr(item, subs, used, budget)?);
            }
            Expr::new(
                Kind::Template {
                    items: next,
                    literals: literals.clone(),
                },
                0,
                0,
            )
        }
        Kind::List(items) => {
            let mut next = Vec::with_capacity(items.len());
            for item in items {
                next.push(substitute_expr(item, subs, used, budget)?);
            }
            Expr::new(Kind::List(next), 0, 0)
        }
        Kind::Map(entries) => {
            let mut next = Vec::with_capacity(entries.len());
            for (k, v) in entries {
                next.push((k.clone(), substitute_expr(v, subs, used, budget)?));
            }
            Expr::new(Kind::Map(next), 0, 0)
        }
        Kind::Field { receiver, field } => Expr::new(
            Kind::Field {
                receiver: Box::new(substitute_expr(receiver, subs, used, budget)?),
                field: field.clone(),
            },
            0,
            0,
        ),
        Kind::Call {
            function,
            args,
            method,
        } => {
            let mut next = Vec::with_capacity(args.len());
            for arg in args {
                next.push(substitute_expr(arg, subs, used, budget)?);
            }
            Expr::new(
                Kind::Call {
                    function: function.clone(),
                    args: next,
                    method: *method,
                },
                0,
                0,
            )
        }
        Kind::Binary { op, left, right } => Expr::new(
            Kind::Binary {
                op,
                left: Box::new(substitute_expr(left, subs, used, budget)?),
                right: Box::new(substitute_expr(right, subs, used, budget)?),
            },
            0,
            0,
        ),
        Kind::Unary { op, operand } => Expr::new(
            Kind::Unary {
                op,
                operand: Box::new(substitute_expr(operand, subs, used, budget)?),
            },
            0,
            0,
        ),
        Kind::Lambda { params, body } => {
            let needs_filter = params.iter().any(|p| subs.contains_key(&p.text));
            let next_body = if needs_filter {
                let mut filtered = subs.clone();
                for p in params {
                    filtered.remove(&p.text);
                }
                for (k, rep) in &filtered {
                    if params.iter().any(|p| expr_has_free_var(rep, &p.text))
                        && expr_has_free_var(body, k)
                    {
                        return None;
                    }
                }
                substitute_expr(body, &filtered, used, budget)?
            } else {
                for (k, rep) in subs {
                    if params.iter().any(|p| expr_has_free_var(rep, &p.text))
                        && expr_has_free_var(body, k)
                    {
                        return None;
                    }
                }
                substitute_expr(body, subs, used, budget)?
            };
            Expr::new(
                Kind::Lambda {
                    params: params.clone(),
                    body: Box::new(next_body),
                },
                0,
                0,
            )
        }
        Kind::If {
            condition,
            then,
            otherwise,
        } => {
            let next_cond = Box::new(substitute_expr(condition, subs, used, budget)?);
            let next_then = Box::new(substitute_expr(then, subs, used, budget)?);
            let next_else = match otherwise {
                Some(other) => Some(Box::new(substitute_expr(other, subs, used, budget)?)),
                None => None,
            };
            Expr::new(
                Kind::If {
                    condition: next_cond,
                    then: next_then,
                    otherwise: next_else,
                },
                0,
                0,
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The expression's structure in Rhai-like prefix form.
    fn shape(expr: &Expr) -> String {
        match &expr.kind {
            Kind::Int(value) => value.to_string(),
            Kind::Float(value) => format!("{value:?}"),
            Kind::Str(value) => format!("{value:?}"),
            Kind::Template { items, .. } => format!(
                "(` {})",
                items.iter().map(shape).collect::<Vec<_>>().join(" ")
            ),
            Kind::Bool(value) => value.to_string(),
            Kind::Unit => "()".into(),
            Kind::Name(name) => name.text.clone(),
            Kind::List(items) => format!(
                "[{}]",
                items.iter().map(shape).collect::<Vec<_>>().join(" ")
            ),
            Kind::Map(entries) => format!(
                "#{{{}}}",
                entries
                    .iter()
                    .map(|(key, value)| format!("{}: {}", key.text, shape(value)))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            Kind::Field { receiver, field } => format!("(. {} {})", shape(receiver), field.text),
            Kind::Call { function, args, .. } => format!(
                "({} {})",
                function.text,
                args.iter().map(shape).collect::<Vec<_>>().join(" ")
            ),
            Kind::Binary { op, left, right } => {
                format!("({op} {} {})", shape(left), shape(right))
            }
            Kind::Unary { op, operand } => format!("({op} {})", shape(operand)),
            Kind::Lambda { params, body } => format!(
                "(|{}| {})",
                params
                    .iter()
                    .map(|param| param.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
                shape(body)
            ),
            Kind::If {
                condition,
                then,
                otherwise,
            } => format!(
                "(if {} {}{})",
                shape(condition),
                shape(then),
                otherwise
                    .as_ref()
                    .map_or_else(String::new, |otherwise| format!(" {}", shape(otherwise)))
            ),
        }
    }

    fn read(text: &str) -> String {
        shape(&parse(text).unwrap())
    }

    #[test]
    fn groups_as_rhai_does() {
        assert_eq!(
            read("a || b && c == d < e + f * g"),
            "(|| a (&& b (== c (< d (+ e (* f g))))))"
        );
        assert_eq!(read("a - b - c"), "(- (- a b) c)");
        assert_eq!(read("!a == b"), "(== (! a) b)");
        assert_eq!(read("-a.b.c(1)"), "(- (c (. a b) 1))");
        assert_eq!(read("(a + b) * c"), "(* (+ a b) c)");
        assert_eq!(read("f() + [1, \"x\",]"), "(+ (f ) [1 \"x\"])");
        assert_eq!(read("() != 1.5"), "(!= () 1.5)");
        assert_eq!(read("a ?? b + 1 > c"), "(> (?? a (+ b 1)) c)");
        assert_eq!(read("a == b ?? c ?? d"), "(== a (?? (?? b c) d))");
        assert_eq!(
            read("if a > 1 { \"x\" } else if b { 2 } else { c ?? 3 }"),
            "(if (> a 1) \"x\" (if b 2 (?? c 3)))"
        );
        assert_eq!(read("1 + if a { 1 }"), "(+ 1 (if a 1))");
        // Rhai reads a `.` after any primary expression, an `if` too.
        assert_eq!(read("if a { 1 } else { 2 }.f()"), "(f (if a 1 2))");
        assert_eq!(
            read("#{ a: 1, \"b c\": #{}, d: x.y, } + m"),
            "(+ #{a: 1, b c: #{}, d: (. x y)} m)"
        );
        assert_eq!(read("#{ a: 1 }.a"), "(. #{a: 1} a)");
    }

    #[test]
    fn does_not_read_the_rest_of_rhai() {
        for text in [
            "#{ a 1 }",
            "#{ 1: 2 }",
            "#{ a: 1 b: 2 }",
            "a::b",
            "if a { 1; 2 }",
            "if a 1",
            "if a { 1 } else 2",
            "{ 1 }",
            "a in b",
            "a[0]",
            "a.",
            "f(",
            "1 +",
            "a b",
            "x.1",
            "",
            // A bar alone is no operator the DSL reads, and a lambda's
            // parameters are names.
            "a | b",
            "|1| x",
            "|x x",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }

    // FR-AUTO-072 (DR-0065): a lambda, its parameters, and its body, as
    // far as it goes.
    #[test]
    fn reads_lambdas() {
        assert_eq!(
            read("tasks.filter(|t| t.checked)"),
            "(filter tasks (|t| (. t checked)))"
        );
        assert_eq!(
            read("tasks.reduce(|total, t| total + 1, 0)"),
            "(reduce tasks (|total t| (+ total 1)) 0)"
        );
        assert_eq!(read("f(|| 1)"), "(f (|| 1))");
        assert_eq!(
            read("tasks.map(|t| t > 1 && t < 3)"),
            "(map tasks (|t| (&& (> t 1) (< t 3))))"
        );
    }

    // FR-AUTO-119 (DR-0070): a template is a primary expression holding the
    // expression of each `${…}`, each where it is written.
    #[test]
    fn reads_templates_with_their_parts() {
        assert_eq!(
            read("`done at ${p + 1}% by ${who.name}` + x"),
            "(+ (` (+ p 1) (. who name)) x)"
        );
        assert_eq!(read("`plain` == s"), "(== \"plain\" s)");
        assert_eq!(
            read("tasks.map(|t| `${t.label}: ${ `${t.n}` }`)"),
            "(map tasks (|t| (` (. t label) (` (. t n)))))"
        );
        assert_eq!(read("`${a}`.len()"), "(len (` a))");
        let expr = parse("`é ${ab} ${ c }`").unwrap();
        let Kind::Template { items, .. } = &expr.kind else {
            panic!("no template");
        };
        assert_eq!((expr.from, expr.to), (0, 16));
        assert_eq!((items[0].from, items[0].to), (5, 7));
        assert_eq!((items[1].from, items[1].to), (12, 13));
        // A `${…}` the checker does not read, or that holds more than one
        // expression.
        for text in [
            "`${}`",
            "`${a b}`",
            "`${a; b}`",
            "`${ let x = 1 }`",
            "`${a`",
        ] {
            assert_eq!(parse(text), None, "{text}");
        }
    }

    #[test]
    fn spans_cover_the_brackets() {
        let expr = parse(" (a + b) ").unwrap();
        assert_eq!((expr.from, expr.to), (1, 8));
        let call = parse("x.f(1)").unwrap();
        assert_eq!((call.from, call.to), (0, 6));
    }

    #[test]
    fn deep_nesting_is_not_read() {
        let deep = format!("{}1{}", "(".repeat(500), ")".repeat(500));
        assert_eq!(parse(&deep), None);
        let long = vec!["1"; 5000].join(" + ");
        assert_eq!(parse(&long), None);
        let chain = format!("a{}", ".b".repeat(5000));
        assert_eq!(parse(&chain), None);
    }
}
