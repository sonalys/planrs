use crate::error::{Error, Result};
use crate::model::{DirectTypeRef, Model, RelationDefinition, Rewrite, TypeDefinition};

/// Parse the relationship schema DSL.
///
/// The accepted syntax is the familiar schema 1.1 form:
///
/// ```text
/// model
///   schema 1.1
///
/// type user
///
/// type folder
///   relations
///     define parent: [folder]
///     define viewer: [user, group#member] or editor
///     define can_read: (viewer or editor) but not blocked
/// ```
pub(super) fn parse(input: &str) -> Result<Model> {
    let mut schema_version = "1.1".to_string();
    let mut types: Vec<TypeDefinition> = Vec::new();
    let mut current_type: Option<TypeDefinition> = None;
    let mut in_relations = false;

    for (index, raw_line) in input.lines().enumerate() {
        let line = strip_comment(raw_line);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        if trimmed == "model" {
            continue;
        }
        if let Some(value) = trimmed.strip_prefix("schema ") {
            schema_version = value.trim().to_string();
            continue;
        }
        if let Some(name) = trimmed.strip_prefix("type ") {
            if let Some(definition) = current_type.take() {
                types.push(definition);
            }
            let name = name.trim();
            if name.is_empty() {
                return Err(parse_error(index, "type name is missing"));
            }
            current_type = Some(TypeDefinition {
                name: name.to_string(),
                relations: Vec::new(),
            });
            in_relations = false;
            continue;
        }
        if trimmed == "relations" {
            if current_type.is_none() {
                return Err(parse_error(index, "`relations` outside a type definition"));
            }
            in_relations = true;
            continue;
        }
        if let Some(definition) = trimmed.strip_prefix("define ") {
            let Some(current) = current_type.as_mut() else {
                return Err(parse_error(index, "`define` outside a type definition"));
            };
            if !in_relations {
                return Err(parse_error(
                    index,
                    "`define` must follow a `relations` line",
                ));
            }
            let (name, expression) = definition
                .split_once(':')
                .ok_or_else(|| parse_error(index, "relation definition is missing `:`"))?;
            let name = name.trim();
            if name.is_empty() {
                return Err(parse_error(index, "relation name is missing"));
            }
            let (rewrite, direct_types) = parse_expression(expression, index)?;
            current.relations.push(RelationDefinition {
                name: name.to_string(),
                rewrite,
                direct_types,
            });
            continue;
        }

        return Err(parse_error(index, format!("unexpected line `{trimmed}`")));
    }

    if let Some(definition) = current_type {
        types.push(definition);
    }

    Ok(Model {
        schema_version,
        types,
    })
}

fn parse_error(line: usize, message: impl Into<String>) -> Error {
    Error::invalid_input(format!("line {}: {}", line + 1, message.into()))
}

/// Remove a trailing comment without touching `type#relation` references.
fn strip_comment(line: &str) -> &str {
    let trimmed = line.trim_start();
    if trimmed.starts_with('#') {
        return "";
    }
    match line.find(" #") {
        Some(position) => &line[..position],
        None => line,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Ident(String),
    LBracket,
    RBracket,
    LParen,
    RParen,
    Comma,
    Hash,
    Star,
    Colon,
    Arrow,
}

fn tokenize(input: &str, line: usize) -> Result<Vec<Token>> {
    let mut tokens = Vec::new();
    let mut chars = input.char_indices().peekable();
    while let Some((index, character)) = chars.next() {
        if character.is_whitespace() {
            continue;
        }
        match character {
            '[' => tokens.push(Token::LBracket),
            ']' => tokens.push(Token::RBracket),
            '(' => tokens.push(Token::LParen),
            ')' => tokens.push(Token::RParen),
            ',' => tokens.push(Token::Comma),
            '#' => tokens.push(Token::Hash),
            '*' => tokens.push(Token::Star),
            ':' => tokens.push(Token::Colon),
            '-' => match chars.peek() {
                Some((_, '>')) => {
                    chars.next();
                    tokens.push(Token::Arrow);
                }
                _ => {
                    return Err(parse_error(
                        line,
                        "unexpected character `-` in relation expression",
                    ));
                }
            },
            _ if character.is_ascii_alphanumeric() || character == '_' => {
                let start = index;
                let mut end = index + character.len_utf8();
                while let Some((next_index, next)) = chars.peek() {
                    if next.is_ascii_alphanumeric() || *next == '_' {
                        end = *next_index + next.len_utf8();
                        chars.next();
                    } else {
                        break;
                    }
                }
                tokens.push(Token::Ident(input[start..end].to_string()));
            }
            _ => {
                return Err(parse_error(
                    line,
                    format!("unexpected character `{character}` in relation expression"),
                ));
            }
        }
    }
    Ok(tokens)
}

struct ExpressionParser {
    tokens: Vec<Token>,
    position: usize,
    line: usize,
    direct_types: Vec<DirectTypeRef>,
}

fn parse_expression(input: &str, line: usize) -> Result<(Rewrite, Vec<DirectTypeRef>)> {
    let tokens = tokenize(input, line)?;
    if tokens.is_empty() {
        return Err(parse_error(line, "relation expression is empty"));
    }
    let mut parser = ExpressionParser {
        tokens,
        position: 0,
        line,
        direct_types: Vec::new(),
    };
    let rewrite = parser.parse_or()?;
    if parser.peek().is_some() {
        return Err(parse_error(line, "unexpected trailing tokens"));
    }
    Ok((rewrite, parser.direct_types))
}

impl ExpressionParser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.position)
    }

    fn next(&mut self) -> Option<Token> {
        let token = self.tokens.get(self.position).cloned();
        if token.is_some() {
            self.position += 1;
        }
        token
    }

    fn peek_ident(&self, expected: &str) -> bool {
        matches!(self.peek(), Some(Token::Ident(value)) if value == expected)
    }

    fn take_ident(&mut self, expected: &str) -> Result<bool> {
        if self.peek_ident(expected) {
            self.position += 1;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn expect_ident(&mut self, context: &str) -> Result<String> {
        match self.next() {
            Some(Token::Ident(value)) => Ok(value),
            _ => Err(parse_error(self.line, format!("expected {context}"))),
        }
    }

    fn parse_or(&mut self) -> Result<Rewrite> {
        let mut children = vec![self.parse_and()?];
        while self.take_ident("or")? {
            children.push(self.parse_and()?);
        }
        Ok(Rewrite::union(children))
    }

    fn parse_and(&mut self) -> Result<Rewrite> {
        let mut children = vec![self.parse_unary()?];
        while self.take_ident("and")? {
            children.push(self.parse_unary()?);
        }
        Ok(Rewrite::intersection(children))
    }

    fn parse_unary(&mut self) -> Result<Rewrite> {
        let mut expression = self.parse_primary()?;
        loop {
            if !self.peek_ident("but") {
                break;
            }
            self.position += 1;
            if !self.take_ident("not")? {
                return Err(parse_error(self.line, "`but` must be followed by `not`"));
            }
            let subtract = self.parse_primary()?;
            expression = Rewrite::difference(expression, subtract);
        }
        Ok(expression)
    }

    fn parse_primary(&mut self) -> Result<Rewrite> {
        match self.next() {
            Some(Token::LBracket) => {
                loop {
                    let type_name = self.expect_ident("a type name")?;
                    let mut wildcard = false;
                    let mut relation = None;
                    match self.peek() {
                        Some(Token::Hash) => {
                            self.position += 1;
                            relation = Some(self.expect_ident("a userset relation")?);
                        }
                        Some(Token::Colon) => {
                            self.position += 1;
                            match self.next() {
                                Some(Token::Star) => wildcard = true,
                                _ => {
                                    return Err(parse_error(
                                        self.line,
                                        "`:` in a type restriction must be followed by `*`",
                                    ));
                                }
                            }
                        }
                        _ => {}
                    }
                    let direct_type = if wildcard {
                        DirectTypeRef::wildcard(type_name)
                    } else if let Some(relation) = relation {
                        DirectTypeRef::userset(type_name, relation)
                    } else {
                        DirectTypeRef::new(type_name)
                    };
                    if !self.direct_types.contains(&direct_type) {
                        self.direct_types.push(direct_type);
                    }
                    match self.next() {
                        Some(Token::Comma) => continue,
                        Some(Token::RBracket) => break,
                        _ => {
                            return Err(parse_error(
                                self.line,
                                "expected `,` or `]` in a type restriction",
                            ));
                        }
                    }
                }
                Ok(Rewrite::This)
            }
            Some(Token::LParen) => {
                let expression = self.parse_or()?;
                match self.next() {
                    Some(Token::RParen) => Ok(expression),
                    _ => Err(parse_error(self.line, "missing `)`")),
                }
            }
            Some(Token::Ident(name)) => {
                if self.take_ident("from")? {
                    let computed = name;
                    let tupleset = self.expect_ident("a linking relation after `from`")?;
                    Ok(Rewrite::TupleToUserset { tupleset, computed })
                } else if self.peek() == Some(&Token::Arrow) {
                    self.position += 1;
                    let tupleset = name;
                    let computed = self.expect_ident("a computed relation after `->`")?;
                    Ok(Rewrite::TupleToUserset { tupleset, computed })
                } else {
                    Ok(Rewrite::Computed { relation: name })
                }
            }
            _ => Err(parse_error(
                self.line,
                "expected a type restriction, parenthesized expression, or relation",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_types_relations_and_expressions() {
        let model = parse(
            r#"
model
  schema 1.1

# a comment
type user

type group
  relations
    define member: [user, group#member]

type folder
  relations
    define parent: [folder]
    define viewer: [user, user:*] or editor
    define editor: [user] or owner
    define owner: [user]
    define can_read: (viewer or editor) but not blocked
    define blocked: [user]
    define nested: a and (b or c) but not d
    define a: [user]
    define b: [user]
    define c: [user]
    define d: [user]
"#,
        )
        .unwrap();

        assert_eq!(model.schema_version, "1.1");
        assert_eq!(model.types.len(), 3);
        let group = model.type_definition("group").unwrap();
        assert_eq!(
            group.relations[0].direct_types,
            vec![
                DirectTypeRef::new("user"),
                DirectTypeRef::userset("group", "member")
            ]
        );

        let folder = model.type_definition("folder").unwrap();
        let viewer = &folder.relations[1];
        assert_eq!(
            viewer.direct_types,
            vec![DirectTypeRef::new("user"), DirectTypeRef::wildcard("user")]
        );
        assert!(matches!(viewer.rewrite, Rewrite::Union { .. }));

        let nested = folder
            .relations
            .iter()
            .find(|relation| relation.name == "nested")
            .unwrap();
        let Rewrite::Intersection { children } = &nested.rewrite else {
            panic!("`but not` binds tighter than `and`");
        };
        assert!(matches!(children[1], Rewrite::Difference { .. }));
    }

    #[test]
    fn precedence_is_or_then_and_then_but_not() {
        let model = parse(
            r#"
model
  schema 1.1
type user
type doc
  relations
    define a: [user]
    define b: [user]
    define c: [user]
    define d: [user]
    define r: a or b and c but not d
"#,
        )
        .unwrap();
        let relation = model.relation("doc", "r").unwrap();
        let Rewrite::Union { children } = &relation.rewrite else {
            panic!("expected union, got {:?}", relation.rewrite);
        };
        assert_eq!(children.len(), 2);
        let Rewrite::Intersection { children } = &children[1] else {
            panic!("expected intersection");
        };
        assert_eq!(children.len(), 2);
        assert!(matches!(children[1], Rewrite::Difference { .. }));
    }

    #[test]
    fn parses_arrow_tuple_to_userset() {
        let model = parse(
            r#"
model
  schema 1.1
type user
type folder
  relations
    define parent: [folder]
    define viewer: [user] or viewer from parent
    define can_read: viewer or (parent->can_read)
"#,
        )
        .unwrap();
        let relation = model.relation("folder", "can_read").unwrap();
        let Rewrite::Union { children } = &relation.rewrite else {
            panic!("expected union, got {:?}", relation.rewrite);
        };
        assert_eq!(
            children[1],
            Rewrite::TupleToUserset {
                tupleset: "parent".to_string(),
                computed: "can_read".to_string(),
            }
        );
    }

    #[test]
    fn rejects_unknown_references() {
        let error = Model::parse(
            r#"
model
  schema 1.1
type user
type doc
  relations
    define viewer: [user] or missing
"#,
        )
        .unwrap_err();
        assert!(error.to_string().contains("undefined relation"));
    }

    #[test]
    fn rejects_computed_cycles() {
        let error = Model::parse(
            r#"
model
  schema 1.1
type user
type doc
  relations
    define a: b
    define b: a
"#,
        )
        .unwrap_err();
        assert!(error.to_string().contains("cyclic computed relation"));
    }
}
