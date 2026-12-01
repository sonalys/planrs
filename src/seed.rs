//! Starter workspace data.
//!
//! Onboarding creates the demo workspace once, on the server, so every client
//! opens the same documents without racing to seed them from the browser.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::{
    crdt::{CrdtDocument, CrdtError, SectionType, SetSection},
    ports::repository::{
        AccessRepository, DocumentId, DocumentRepository, DocumentSummary, RepositoryError,
        RepositoryResult, SubjectId, UserId, UserRepository,
    },
};

/// Why the starter workspace could not be created.
#[derive(Debug, thiserror::Error)]
pub enum SeedError {
    #[error(transparent)]
    Repository(#[from] RepositoryError),
    #[error("Failed to build a seeded document")]
    Document(#[from] CrdtError),
    #[error("Failed to encode the workspace index")]
    Index(#[from] serde_json::Error),
    #[error("Seeded document {0} disappeared")]
    Missing(DocumentId),
}

/// Root folder key. Every folder key is a path of UUID segments, starting with
/// this fixed workspace root.
pub const WORKSPACE_FOLDER: &str = "0190a000-0000-7000-8000-000000000001";

/// Baseline roles created by the seed. New roles can be added here without
/// touching the authorization or sharing code.
const SEEDED_ROLES: &[(&str, bool)] = &[("admin", true), ("member", false)];
pub const PROJECTS_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000002"
);
pub const RESOURCES_FOLDER: &str = concat!(
    "0190a000-0000-7000-8000-000000000001",
    "/0190a000-0000-7000-8000-000000000003"
);
const PAGE_CONTENT_TYPE: &str = "page";
const INDEX_CONTENT_TYPE: &str = "workspace-index";

#[derive(Debug, Clone)]
pub struct SeedResult {
    pub index_id: DocumentId,
    pub welcome_page_id: DocumentId,
}

struct Seeder<'a> {
    documents: &'a dyn DocumentRepository,
    access: &'a dyn AccessRepository,
    actor_id: UserId,
    owner: String,
}

/// The title of a seeded checklist block's list document.
const CHECKLIST_LIST_TITLE: &str = "📋 Checklist";

/// One seeded page block. A checklist block is written once its page exists:
/// its list document is a part of the page and its entries are parts of the
/// list (DR-0023, DR-0034), so the page id must be known first.
enum SeedBlock {
    /// A block stored as it is.
    Stored(Value),
    /// A checklist block with the entries (label, done) of its own list.
    Checklist {
        id: String,
        entries: &'static [(&'static str, bool)],
    },
}

impl SeedBlock {
    /// The block's id, so a later page can name it in a view.
    fn id(&self) -> String {
        match self {
            Self::Stored(block) => block["id"].as_str().unwrap_or_default().to_string(),
            Self::Checklist { id, .. } => id.clone(),
        }
    }
}

/// One seeded canvas object. `text` is a full property value so it can be a
/// string or a reference to another document's property. `style` holds the
/// optional properties (`stroke_style`, `corner`, `text_align`, `text_valign`)
/// an object sets only when it departs from the default.
struct CanvasObjectSpec {
    shape: &'static str,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    text: Value,
    fill: &'static str,
    style: &'static [(&'static str, &'static str)],
}

/// A seeded canvas object that keeps every default look.
const NO_STYLE: &[(&str, &str)] = &[];

/// One seeded canvas arrow. `points` are the dots its path passes through, in
/// canvas coordinates; none makes it straight.
struct CanvasArrowSpec<'a> {
    start: &'a str,
    end: &'a str,
    points: &'a [(f64, f64)],
    stroke_style: &'static str,
}

struct PageSpec<'a> {
    folder: &'a str,
    title: &'a str,
    icon: &'a str,
    sections: Vec<SeedBlock>,
    user_properties: Map<String, Value>,
}

/// Idempotently creates the workspace roles before any user references them.
pub async fn seed_roles(users: &dyn UserRepository) -> RepositoryResult<()> {
    for (name, is_admin) in SEEDED_ROLES {
        users.ensure_role(name, *is_admin).await?;
    }
    Ok(())
}

/// Creates the demo workspace after the bootstrap admin exists.
#[tracing::instrument(
    name = "seed.starter_workspace",
    skip(documents, access),
    fields(actor_id = %actor_id, username = %username)
)]
pub async fn create_starter_workspace(
    documents: &dyn DocumentRepository,
    access: &dyn AccessRepository,
    actor_id: UserId,
    username: &str,
) -> Result<SeedResult, SeedError> {
    Seeder {
        documents,
        access,
        actor_id,
        owner: if username.trim().is_empty() {
            "Workspace admin".to_string()
        } else {
            username.trim().to_string()
        },
    }
    .run()
    .await
}

impl Seeder<'_> {
    async fn run(&self) -> Result<SeedResult, SeedError> {
        // Admins are regular relation subjects too. The system tuple carries
        // workspace management capabilities; the folder grant gives them
        // content access without a code-level admin bypass.
        self.access
            .set_relation(
                &SubjectId::role("admin"),
                "system",
                crate::auth::WORKSPACE_SYSTEM,
                "admin",
            )
            .await?;
        self.access
            .set_relation(
                &SubjectId::role("admin"),
                "folder",
                WORKSPACE_FOLDER,
                "editor",
            )
            .await?;

        let launch_checklist = checklist_section(&[
            ("Ship the generic page-section model", true),
            ("Verify offline edits replay", true),
            ("Review sharing rules", false),
            ("Publish the demo workspace", false),
        ]);
        let launch_checklist_id = launch_checklist.id();
        let launch = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Launch checklist",
                icon: "🚀",
                sections: vec![
                    text("<p>This page owns the checklist that the <strong>Project hub</strong> renders as a live view. Toggle an item here and the hub follows; the view on the hub is read-only.</p>"),
                    launch_checklist,
                ],
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "In progress" },
                    "Due": { "type": "date", "value": "2026-12-15" },
                })),
            })
            .await?;

        let tour_intro = format!(
            "<p>Every block is an opaque entry in one ordered <code>page_blocks</code> array. This page links to the {}.</p>",
            reference(launch.id, "🚀 Launch checklist", None),
        );
        let tour = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Feature tour",
                icon: "🧭",
                sections: vec![
                    heading(2, "A tour of the page model"),
                    text(&tour_intro),
                    heading(2, "Views and checklists"),
                    text("<p>The Project hub does not own its checklist. It renders a <strong>view</strong> of the Launch checklist page's checklist block, so both stay in sync. Add one with <code>/view</code> at the start of a new block, choose a page, then pick one of its blocks: text, a heading, a checklist, a table, or a canvas.</p>"),
                    heading(2, "References and mentions"),
                    text("<p>Type <code>#</code> in a text block to insert a reference to a page, a section, or a property. Type <code>@</code> to mention a workspace member, or <code>@me</code> to tag yourself. Labels resolve live and redact when the target is not readable.</p>"),
                    heading(2, "Offline first"),
                    text("<p>Disconnect the network, type an edit, then reconnect. The pending Yrs update replays over the shared WebSocket and the server acknowledges it.</p>"),
                    checklist_section(&[
                        ("Read the opaque block model", true),
                        ("Insert a reference with #", false),
                        ("Edit an opaque block in place", false),
                    ]),
                ],
                user_properties: properties(json!({
                    "Related page": { "type": "reference", "value": { "$ref": launch.id.to_string() } },
                    "Status": { "type": "string", "value": "Draft" },
                    "Confidence": { "type": "float", "value": 0.85 },
                    "Components": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["text", "checklist", "view"]
                    },
                    "Meta": { "type": "dict", "value": { "stage": "beta", "owner": &self.owner } },
                    "Region": {
                        "type": "coordinates",
                        "value": { "lat": -23.5505, "lng": -46.6333 }
                    },
                })),
            })
            .await?;

        let project_intro = format!(
            "<p>This page lives in a sub-folder and links back to the {}. Its checklist is a live view of the Launch checklist, not a local copy.</p>",
            reference(tour.id, "🧭 Feature tour", None),
        );
        let project = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Project hub",
                icon: "📚",
                sections: vec![
                    text(&project_intro),
                    view_block(launch.id, &launch_checklist_id),
                ],
                user_properties: properties(json!({
                    "Related page": { "type": "reference", "value": { "$ref": tour.id.to_string() } },
                    "Status": { "type": "string", "value": "Active" },
                    "Teams": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["Design", "Engineering"]
                    },
                    "Launch date": { "type": "date", "value": "2026-12-15" },
                    "Docs": { "type": "url", "value": "https://github.com/sonalys/planrs" },
                })),
            })
            .await?;

        let title_column = new_id();
        let status_column = new_id();
        let due_column = new_id();
        let mut cells = Map::new();
        for (page, column, path, value) in [
            (
                launch.id,
                &title_column,
                "title",
                Value::String(launch.id.to_string()),
            ),
            (
                launch.id,
                &status_column,
                "Status",
                Value::String(launch.id.to_string()),
            ),
            (
                launch.id,
                &due_column,
                "Due",
                Value::String(launch.id.to_string()),
            ),
            (
                project.id,
                &title_column,
                "title",
                Value::String(project.id.to_string()),
            ),
            (
                project.id,
                &status_column,
                "Status",
                Value::String(project.id.to_string()),
            ),
            (
                project.id,
                &due_column,
                "Launch date",
                Value::String(project.id.to_string()),
            ),
        ] {
            cells.insert(
                format!("{page}|{column}"),
                json!({ "$ref": value, "path": path }),
            );
        }
        let tracker = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Release tracker",
                icon: "📊",
                sections: vec![
                    text("<p>Each row is a page and each cell independently links the property it shows. The cells below pull Status and Due from different documents, so one table can combine properties from several pages. Click a cell to edit the linked value, or use the link action to relink it.</p>"),
                    heading(2, "Tracked releases"),
                    table_section(&json!({
                        "columns": [
                            { "id": title_column, "name": "Title", "type": "reference" },
                            { "id": status_column, "name": "Status", "type": "string" },
                            { "id": due_column, "name": "Due", "type": "date" },
                        ],
                        "rows": [
                            { "$ref": launch.id.to_string() },
                            { "$ref": project.id.to_string() },
                        ],
                        "cells": Value::Object(cells),
                    })),
                ],
                user_properties: Map::new(),
            })
            .await?;

        let shared_intro = "<p>This page lives in a folder shared with <strong>anyone who has the link</strong>.</p>";
        let shared = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "Shared resources",
                icon: "🌐",
                sections: vec![
                    text(shared_intro),
                    checklist_section(&[
                        ("Open this page through its public link", false),
                        ("Compare it with the workspace-only pages as a guest", false),
                    ]),
                ],
                user_properties: properties(json!({
                    "Visibility": { "type": "string", "value": "Anyone with the link" },
                })),
            })
            .await?;

        // Shared fixtures for the read-only and redaction scenarios. They live
        // in the public folder so a guest can open the gallery through its
        // public link and see the same content without write access. The
        // gallery views this page's introduction, checklist, and table.
        let source_intro = text(
            "<p>This page is the shared source for the gallery's views. Its checklist is shared as a <strong>viewer</strong>, so its checkboxes stay disabled outside the owner's session.</p>",
        );
        let source_intro_id = source_intro.id();
        let source_checklist = checklist_section(&[
            ("Open this page through the public link", true),
            ("Try to toggle this item as a guest", false),
            ("Confirm the checkbox stays read-only", false),
        ]);
        let source_checklist_id = source_checklist.id();
        let read_only_checklist = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "Read-only checklist",
                icon: "🔒",
                sections: vec![source_intro, source_checklist],
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "Viewer access" },
                    "Due": { "type": "date", "value": "2026-12-20" },
                    "Tags": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["checklist", "read-only", "shared"]
                    },
                })),
            })
            .await?;

        let read_only_entry = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "Read-only table entry",
                icon: "🔒",
                sections: vec![text("<p>This page is a <strong>viewer-only</strong> row in the feature table. Its cells link back to these properties and cannot be edited outside the owner's session.</p>")],
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "Blocked" },
                    "Due": { "type": "date", "value": "2026-12-31" },
                    "Tags": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["table", "read-only", "shared"]
                    },
                })),
            })
            .await?;

        let private_notes = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Private notes",
                icon: "🔐",
                sections: vec![text("<p>This page is workspace-only. Guests never learn its title, so references to it render as <strong>Redacted</strong>.</p>")],
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "Private" },
                })),
            })
            .await?;

        for id in [read_only_checklist.id, read_only_entry.id] {
            self.access
                .set_relation(&SubjectId::public(), "document", &id.to_string(), "viewer")
                .await?;
            self.access
                .set_relation(
                    &SubjectId::role("member"),
                    "document",
                    &id.to_string(),
                    "viewer",
                )
                .await?;
        }

        let title_column = new_id();
        let status_column = new_id();
        let due_column = new_id();
        let tags_column = new_id();
        let feature_rows = [read_only_checklist.id, read_only_entry.id, private_notes.id];
        let mut feature_cells = Map::new();
        for row in feature_rows {
            for (column, path) in [
                (&title_column, "title"),
                (&status_column, "Status"),
                (&due_column, "Due"),
                (&tags_column, "Tags"),
            ] {
                feature_cells.insert(
                    format!("{row}|{column}"),
                    json!({ "$ref": row.to_string(), "path": path }),
                );
            }
        }
        let feature_table = json!({
            "columns": [
                { "id": title_column, "name": "Title", "type": "reference" },
                { "id": status_column, "name": "Status", "type": "string" },
                { "id": due_column, "name": "Due", "type": "date" },
                { "id": tags_column, "name": "Tags", "type": "list" },
            ],
            "rows": feature_rows
                .iter()
                .map(|row| json!({ "$ref": row.to_string() }))
                .collect::<Vec<_>>(),
            "cells": Value::Object(feature_cells),
        });
        // The checklist page also owns the table the gallery views. Its rows
        // name pages created after it, so the table is added after them.
        let source_table = table_section(&feature_table);
        let source_table_id = source_table.id();
        self.append_sections(
            read_only_checklist.id,
            vec![heading(2, "Shared table"), source_table],
        )
        .await?;

        let gallery_intro = format!(
            "<p>One page for every page feature. The checklist, table, and text below are <strong>views</strong>: each one shows a block of the {} page and stays in sync with it. The local table and checklist beneath them are owned by this page. <strong>Tags</strong> are the list property in the page properties.</p><p>Open this page through its public link as a guest to try a read-only checklist, a read-only table entry, and one redacted reference. The {} is workspace-only, so guests see it redacted. Ask {} or type <code>@</code> to mention a teammate.</p>",
            reference(read_only_checklist.id, "🔒 Read-only checklist", None),
            reference(private_notes.id, "🔐 Private notes", None),
            mention(self.actor_id, &self.owner),
        );
        let gallery_sections = vec![
            heading(2, "Views, tags, tables, and checklists"),
            text(&gallery_intro),
            heading(2, "Checklist view"),
            text(
                "<p>This block is a view of the read-only checklist page's checklist. Editing the source updates this block, and the block never owns a second copy.</p>",
            ),
            view_block(read_only_checklist.id, &source_checklist_id),
            heading(2, "Table view"),
            text(
                "<p>This block is a view of the source page's table. Its cells link to the source properties and are read-only for everyone; edit them on the source page.</p>",
            ),
            view_block(read_only_checklist.id, &source_table_id),
            heading(2, "Text view"),
            text(
                "<p>A view can show any block of another page, not only a checklist or a table. This one shows the source page's introduction; edit the text there and the view follows.</p>",
            ),
            view_block(read_only_checklist.id, &source_intro_id),
            heading(2, "Local table"),
            text(
                "<p>The local table links each cell to the row page's property. The private row is redacted for guests, and the read-only row cannot be edited by a viewer.</p>",
            ),
            table_section(&feature_table),
            heading(2, "Local checklist"),
            text(
                "<p>This checklist belongs to the gallery itself. The owner can edit it; a public or member reader sees it read-only.</p>",
            ),
            checklist_section(&[
                ("Open the public link as a guest", false),
                ("Confirm the checklist is read-only", false),
                ("Check the redacted private reference", false),
            ]),
        ];
        let gallery = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "All features",
                icon: "🧪",
                sections: gallery_sections,
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "Showcase" },
                    "Tags": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["views", "tags", "tables", "checklists", "read-only"]
                    },
                    "Related pages": {
                        "type": "list",
                        "item_type": "reference",
                        "value": [
                            { "$ref": read_only_checklist.id.to_string() },
                            { "$ref": read_only_entry.id.to_string() }
                        ]
                    },
                    "Owner": { "type": "user", "value": { "$user": self.actor_id.to_string() } },
                    "Visibility": { "type": "string", "value": "Public read-only" },
                })),
            })
            .await?;

        // Canvas objects are parts of the canvas block: each one names the
        // gallery as its parent and the block as its source, so the block id
        // is chosen first and the block is appended once the gallery exists.
        let canvas_id = new_id();
        let mut canvas_objects = Vec::new();
        for (shape, x, y, width, height, label, fill, style) in [
            (
                "rectangle",
                40.0,
                60.0,
                160.0,
                80.0,
                canvas_string("Plan"),
                "#a5d8ff",
                &[("text_align", "left"), ("text_valign", "top")][..],
            ),
            (
                "diamond",
                270.0,
                40.0,
                180.0,
                120.0,
                canvas_string("Review?"),
                "#ffec99",
                NO_STYLE,
            ),
            (
                "ellipse",
                520.0,
                60.0,
                160.0,
                80.0,
                canvas_string("Ship"),
                "#b2f2bb",
                NO_STYLE,
            ),
            (
                "text",
                40.0,
                230.0,
                280.0,
                40.0,
                canvas_string("Every shape is a document"),
                "transparent",
                NO_STYLE,
            ),
            (
                "rectangle",
                400.0,
                210.0,
                280.0,
                80.0,
                json!({
                    "type": "reference",
                    "value": {
                        "$ref": read_only_checklist.id.to_string(),
                        "property": "title",
                    },
                }),
                "#ffc9c9",
                &[("stroke_style", "dashed"), ("corner", "sharp")][..],
            ),
        ] {
            canvas_objects.push(
                self.create_canvas_object(
                    gallery.id,
                    &canvas_id,
                    CanvasObjectSpec {
                        shape,
                        x,
                        y,
                        width,
                        height,
                        text: label,
                        fill,
                        style,
                    },
                )
                .await?,
            );
        }
        // Arrows join the first three shapes and are listed after them, so
        // they stack on top. The second one bends through a dot midway between
        // the "Review?" and "Ship" centres (360,100 and 600,100), 50 above.
        let canvas_object_id = |index: usize| -> String {
            canvas_objects[index]["$ref"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        };
        let (plan, review, ship) = (
            canvas_object_id(0),
            canvas_object_id(1),
            canvas_object_id(2),
        );
        for arrow in [
            CanvasArrowSpec {
                start: &plan,
                end: &review,
                points: &[],
                stroke_style: "solid",
            },
            CanvasArrowSpec {
                start: &review,
                end: &ship,
                points: &[(480.0, 50.0)],
                stroke_style: "dotted",
            },
        ] {
            canvas_objects.push(
                self.create_canvas_arrow(gallery.id, &canvas_id, arrow)
                    .await?,
            );
        }
        self.append_sections(
            gallery.id,
            vec![
            heading(2, "Canvas"),
            text("<p>Every shape on this canvas is its own document, owned by the block as one of its parts. The red box takes its label from the read-only checklist page's title, so renaming that page renames the box.</p>"),
            canvas_section(&canvas_id, &canvas_objects, 420),
        ],
        )
        .await?;

        // A view of the gallery's canvas, on another page: a view can show
        // any block except another view (FR-SECTION-077).
        let canvas_view_intro = format!(
            "<p>A view can show any block of another page: text, a heading, a checklist, a table, or a canvas. The canvas below is a view of the one on the {} page; its shapes are read-only here.</p>",
            reference(gallery.id, "🧪 All features", None),
        );
        self.append_sections(
            tour.id,
            vec![
                heading(2, "Views of any block"),
                text(&canvas_view_intro),
                view_block(gallery.id, &canvas_id),
            ],
        )
        .await?;

        let welcome_intro = format!(
            "<p>This workspace shows the full page model: opaque page blocks, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the {} or open the {}.</p><p>The {} collects views, tags, tables, checklists, read-only sharing, and redaction on one page. The Project hub is currently {} and its checklist is a live view of the {}.</p>",
            reference(tour.id, "🧭 Feature tour", None),
            reference(project.id, "📚 Project hub", None),
            reference(gallery.id, "🧪 All features", None),
            reference(project.id, "Active", Some("Status")),
            reference(launch.id, "🚀 Launch checklist", None),
        );
        let welcome = self
            .create_page(PageSpec {
                folder: WORKSPACE_FOLDER,
                title: "Welcome to planrs",
                icon: "👋",
                sections: vec![
                    heading(2, "Welcome to the planrs demo"),
                    text(&welcome_intro),
                    heading(2, "Try these features"),
                    text(&format!(
                        "<ul><li>Type <code>#</code> at the start of a line for a heading, or <code>/</code> for a checklist or table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the {} to see views, tags, tables, checklists, read-only sharing, and redaction in one place.</li><li>Open the {} to see table cells linking properties from different documents.</li><li>Open the {} page through its public link.</li><li>Share a page with a teammate from the Share dialog.</li></ul>",
                        reference(gallery.id, "🧪 All features", None),
                        reference(tracker.id, "📊 Release tracker", None),
                        reference(shared.id, "🌐 Shared resources", None),
                    )),
                    heading(2, "Sharing model"),
                    text("<p>The <strong>Resources</strong> folder is shared with anyone who has the link. Everything else is workspace-only. Authors always keep write access, and access checks run in the WASM ReBAC core offline and on the server online.</p>"),
                    checklist_section(&[
                        ("Open the Feature tour from the sidebar", false),
                        ("Toggle a checklist item", false),
                        ("Open the Related page property", false),
                        ("Insert a reference with #", false),
                        ("Select text to format it", true),
                    ]),
                ],
                user_properties: properties(json!({
                    "Related page": { "type": "reference", "value": { "$ref": project.id.to_string() } },
                    "Status": { "type": "string", "value": "Ready" },
                    "Docs": { "type": "url", "value": "https://github.com/sonalys/planrs" },
                    "Release": { "type": "date", "value": "2026-12-15" },
                    "Priority": { "type": "integer", "value": 1 },
                    "Tags": {
                        "type": "list",
                        "item_type": "string",
                        "value": ["CRDT", "offline", "ReBAC"]
                    },
                    "Owner": { "type": "user", "value": { "$user": self.actor_id.to_string() } },
                    "Visibility": { "type": "string", "value": "Workspace members" },
                })),
            })
            .await?;

        let public_link = format!("#/p/{}", shared.id);
        self.set_properties(
            shared.id,
            properties(json!({
                "Public link": { "type": "url", "value": &public_link },
            })),
        )
        .await?;
        self.set_properties(
            welcome.id,
            properties(json!({
                "Public demo": { "type": "url", "value": &public_link },
            })),
        )
        .await?;

        self.access
            .set_relation(&SubjectId::public(), "folder", RESOURCES_FOLDER, "viewer")
            .await?;

        let index = self.create_index().await?;
        Ok(SeedResult {
            index_id: index.id,
            welcome_page_id: welcome.id,
        })
    }

    async fn create_page(&self, spec: PageSpec<'_>) -> Result<DocumentSummary, SeedError> {
        let page = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "folder": spec.folder,
            }))
            .await?;
        self.record_owner(page.id).await?;
        let blocks = self.store_blocks(page.id, spec.sections).await?;

        let mut document = CrdtDocument::new();
        document.define_shape("page".to_string(), page_shape())?;
        document.set_property("title", &json!(page_name(spec.title, spec.icon)))?;
        for (key, value) in spec.user_properties {
            document.set_property(&key, &value)?;
        }
        document.set_page_blocks(&Value::Array(blocks))?;
        self.append(&page.id, document).await?;
        Ok(page)
    }

    /// Turn the seeded blocks of `page` into stored ones. Each checklist block
    /// gets its own list, so no block reads the page's `checklist` section.
    async fn store_blocks(
        &self,
        page: DocumentId,
        blocks: Vec<SeedBlock>,
    ) -> Result<Vec<Value>, SeedError> {
        let mut stored = Vec::with_capacity(blocks.len());
        for block in blocks {
            stored.push(match block {
                SeedBlock::Stored(block) => block,
                SeedBlock::Checklist { id, entries } => {
                    let list = self.create_checklist_list(page, entries).await?;
                    json!({
                        "id": id,
                        "type": "checklist",
                        "checklist": { "$ref": list.to_string() },
                    })
                }
            });
        }
        Ok(stored)
    }

    /// Create a checklist block's list: a part of `page` whose `checklist`
    /// section lists `entries`, each a document that is a part of the list.
    async fn create_checklist_list(
        &self,
        page: DocumentId,
        entries: &[(&str, bool)],
    ) -> Result<DocumentId, SeedError> {
        let list = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "parent": page.to_string(),
            }))
            .await?;
        self.record_owner(list.id).await?;
        let mut references = Vec::with_capacity(entries.len());
        for (label, done) in entries {
            references.push(self.create_checklist_item(label, *done, list.id).await?);
        }
        let mut document = CrdtDocument::new();
        document.define_shape("page".to_string(), page_shape())?;
        document.set_property("title", &json!(CHECKLIST_LIST_TITLE))?;
        document.set_section(&SetSection {
            section: "checklist".to_string(),
            value: Value::Array(references),
        })?;
        self.append(&list.id, document).await?;
        Ok(list.id)
    }

    async fn create_checklist_item(
        &self,
        label: &str,
        done: bool,
        parent_id: DocumentId,
    ) -> Result<Value, SeedError> {
        let item = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "parent": parent_id.to_string(),
            }))
            .await?;
        self.record_owner(item.id).await?;
        let mut document = CrdtDocument::new();
        for (key, value) in [("title", json!(label)), ("done", json!(done))] {
            document.set_property(key, &value)?;
        }
        self.append(&item.id, document).await?;
        Ok(json!({
            "$ref": item.id.to_string(),
            "properties": { "label": "title", "done": "done" }
        }))
    }

    /// Create one canvas object as a part of the canvas block `source` on the
    /// page `parent_id`, and return the entry the block lists it by.
    async fn create_canvas_object(
        &self,
        parent_id: DocumentId,
        source: &str,
        spec: CanvasObjectSpec,
    ) -> Result<Value, SeedError> {
        let mut properties = vec![
            ("shape", canvas_string(spec.shape)),
            ("x", canvas_float(spec.x)),
            ("y", canvas_float(spec.y)),
            ("width", canvas_float(spec.width)),
            ("height", canvas_float(spec.height)),
            ("text", spec.text),
            ("fill", canvas_color(spec.fill)),
            ("stroke", canvas_color("#1e1e1e")),
            ("stroke_width", json!({ "type": "integer", "value": 2 })),
        ];
        properties.extend(
            spec.style
                .iter()
                .map(|(key, value)| (*key, canvas_string(value))),
        );
        self.create_canvas_part(parent_id, source, properties).await
    }

    /// Create one canvas arrow joining two objects of the canvas block
    /// `source`, and return the entry the block lists it by.
    async fn create_canvas_arrow(
        &self,
        parent_id: DocumentId,
        source: &str,
        spec: CanvasArrowSpec<'_>,
    ) -> Result<Value, SeedError> {
        let points = spec
            .points
            .iter()
            .flat_map(|(x, y)| [*x, *y])
            .collect::<Vec<_>>();
        self.create_canvas_part(
            parent_id,
            source,
            vec![
                ("shape", canvas_string("arrow")),
                ("start", canvas_reference(spec.start)),
                ("end", canvas_reference(spec.end)),
                (
                    "points",
                    json!({ "type": "list", "item_type": "float", "value": points }),
                ),
                ("stroke", canvas_color("#1e1e1e")),
                ("stroke_width", json!({ "type": "integer", "value": 2 })),
                ("stroke_style", canvas_string(spec.stroke_style)),
            ],
        )
        .await
    }

    /// Create the document behind one canvas object or arrow: a part of the
    /// canvas block `source` on the page `parent_id` with an empty title.
    async fn create_canvas_part(
        &self,
        parent_id: DocumentId,
        source: &str,
        properties: Vec<(&'static str, Value)>,
    ) -> Result<Value, SeedError> {
        let object = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "parent": parent_id.to_string(),
            }))
            .await?;
        self.record_owner(object.id).await?;
        let mut document = CrdtDocument::new();
        for (key, value) in [("title", json!("")), ("source", json!(source))]
            .into_iter()
            .chain(properties)
        {
            document.set_property(key, &value)?;
        }
        self.append(&object.id, document).await?;
        Ok(json!({ "$ref": object.id.to_string() }))
    }

    async fn set_properties(
        &self,
        id: DocumentId,
        user_properties: Map<String, Value>,
    ) -> Result<(), SeedError> {
        let mut document = CrdtDocument::new();
        for (key, value) in user_properties {
            document.set_property(&key, &value)?;
        }
        self.append(&id, document).await
    }

    /// Add blocks after the page's existing ones. Editing the stored document
    /// keeps the new blocks last; a fresh document's blocks would merge at an
    /// arbitrary position among the existing ones. Used when a block needs ids
    /// of documents created later in the seed.
    async fn append_sections(
        &self,
        id: DocumentId,
        sections: Vec<SeedBlock>,
    ) -> Result<(), SeedError> {
        let sections = self.store_blocks(id, sections).await?;
        let mut document = self
            .documents
            .load_document(id)
            .await?
            .ok_or(SeedError::Missing(id))?
            .document;
        let before = document.state_vector();
        for section in sections {
            document.insert_page_block(u32::MAX, &section)?;
        }
        document.validate()?;
        self.documents
            .append_update(id, self.actor_id, &document.encode_state_since(&before))
            .await?
            .map(|_| ())
            .ok_or(SeedError::Missing(id))
    }

    async fn create_index(&self) -> Result<DocumentSummary, SeedError> {
        let index = self
            .documents
            .create_document(&json!({ "content_type": INDEX_CONTENT_TYPE }))
            .await?;
        self.record_owner(index.id).await?;
        let tree = json!({
            "nodes": [{
                "name": "Workspace",
                "icon": "🏠",
                "filter": { "folder": WORKSPACE_FOLDER },
                "children": [
                    {
                        "name": "Projects",
                        "icon": "🚀",
                        "filter": { "folder": PROJECTS_FOLDER },
                        "children": []
                    },
                    {
                        "name": "Resources",
                        "icon": "🌐",
                        "filter": { "folder": RESOURCES_FOLDER },
                        "children": []
                    }
                ]
            }]
        });
        let mut document = CrdtDocument::new();
        document.define_shape(
            "workspace-index".to_string(),
            BTreeMap::from([
                ("title".to_string(), SectionType::String),
                ("tree".to_string(), SectionType::String),
                ("scratch".to_string(), SectionType::String),
            ]),
        )?;
        for (section, value) in [
            ("title", Value::String("planrs".to_string())),
            ("tree", Value::String(serde_json::to_string_pretty(&tree)?)),
            ("scratch", Value::String(String::new())),
        ] {
            document.set_section(&SetSection {
                section: section.to_string(),
                value,
            })?;
        }
        self.append(&index.id, document).await?;
        self.access
            .set_relation(
                &SubjectId::role("admin"),
                "document",
                &index.id.to_string(),
                "editor",
            )
            .await?;
        Ok(index)
    }

    /// Authors own every seeded document, so the bootstrap admin can always
    /// edit the demo even if folder grants are later changed.
    async fn record_owner(&self, id: DocumentId) -> Result<(), SeedError> {
        self.access
            .set_relation(
                &SubjectId::user(self.actor_id),
                "document",
                &id.to_string(),
                "owner",
            )
            .await?;
        Ok(())
    }

    async fn append(&self, id: &DocumentId, document: CrdtDocument) -> Result<(), SeedError> {
        document.validate()?;
        self.documents
            .append_update(*id, self.actor_id, &document.encode_state())
            .await?
            .map(|_| ())
            .ok_or(SeedError::Missing(*id))
    }
}

fn properties(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(properties) => properties,
        _ => Map::new(),
    }
}

fn page_name(title: &str, icon: &str) -> String {
    let icon = icon.trim();
    if icon.is_empty() {
        format!("📄 {title}")
    } else {
        format!("{icon} {title}")
    }
}

fn new_id() -> String {
    planrs_api::PageSectionId::new().to_string()
}

/// The shape of a page and of a checklist block's list document.
fn page_shape() -> BTreeMap<String, SectionType> {
    BTreeMap::from([
        ("checklist".to_string(), SectionType::Array),
        ("scratch".to_string(), SectionType::String),
    ])
}

fn heading(level: u8, value: &str) -> SeedBlock {
    // Headings are authored rich text now; there is no separate block kind.
    SeedBlock::Stored(json!({
        "id": new_id(),
        "type": "text",
        "value": format!("<h{level}>{value}</h{level}>"),
    }))
}

fn text(value: &str) -> SeedBlock {
    SeedBlock::Stored(json!({
        "id": new_id(),
        "type": "text",
        "value": value,
    }))
}

/// A checklist block whose own list holds `entries` (label, done).
fn checklist_section(entries: &'static [(&'static str, bool)]) -> SeedBlock {
    SeedBlock::Checklist {
        id: new_id(),
        entries,
    }
}

/// A view of the block `block` of the page `source`, read-only (DR-0034).
fn view_block(source: DocumentId, block: &str) -> SeedBlock {
    SeedBlock::Stored(json!({
        "id": new_id(),
        "type": "view",
        "view": { "$ref": source.to_string(), "block": block },
    }))
}

fn table_section(table: &Value) -> SeedBlock {
    SeedBlock::Stored(json!({ "id": new_id(), "type": "table", "table": table }))
}

/// `objects` order is the stacking order; the last object is on top.
fn canvas_section(id: &str, objects: &[Value], height: u32) -> SeedBlock {
    SeedBlock::Stored(json!({
        "id": id,
        "type": "canvas",
        "canvas": { "objects": objects, "height": height },
    }))
}

fn canvas_string(value: &str) -> Value {
    json!({ "type": "string", "value": value })
}

/// `value` is a hex colour or `transparent`.
fn canvas_color(value: &str) -> Value {
    json!({ "type": "color", "value": value })
}

fn canvas_reference(id: &str) -> Value {
    json!({ "type": "reference", "value": { "$ref": id } })
}

fn canvas_float(value: f64) -> Value {
    json!({ "type": "float", "value": value })
}

fn reference(id: DocumentId, label: &str, property: Option<&str>) -> String {
    let property = property.unwrap_or("title");
    format!(
        "<span data-doc-ref=\"{id}\" data-doc-property=\"{property}\" class=\"document-reference\">{label}</span>"
    )
}

fn mention(user: UserId, label: &str) -> String {
    format!("<span data-user-id=\"{user}\" class=\"user-mention\">@{label}</span>")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::memory::{InMemoryAccessRepository, InMemoryDocumentRepository};
    use crate::auth::{AccessControl, DocumentMeta, Role};
    use std::collections::BTreeSet;

    fn collect_strings(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::String(text) => out.push(text.clone()),
            Value::Array(items) => {
                for item in items {
                    collect_strings(item, out);
                }
            }
            Value::Object(entries) => {
                for item in entries.values() {
                    collect_strings(item, out);
                }
            }
            _ => {}
        }
    }

    fn attribute(tag: &str, name: &str) -> Option<String> {
        let marker = format!("{name}=\"");
        let start = tag.find(&marker)? + marker.len();
        let end = tag[start..].find('"')? + start;
        Some(tag[start..end].to_string())
    }

    fn references(html: &str) -> Vec<(String, Option<String>, Option<String>)> {
        html.split("<span ")
            .skip(1)
            .filter_map(|chunk| {
                let tag = chunk.split('>').next()?;
                let id = attribute(tag, "data-doc-ref")?;
                Some((
                    id,
                    attribute(tag, "data-doc-section"),
                    attribute(tag, "data-doc-property"),
                ))
            })
            .collect()
    }

    // Requirement: onboarding seeds a demo workspace with a welcome page, a
    // feature tour, a project hub, a launch checklist, and a shared-resources
    // folder. The project hub renders the launch checklist as a live view, the
    // welcome page uses inline references and typed properties, and the
    // Resources folder demonstrates folder-level public access.
    #[tokio::test]
    async fn seeds_index_pages_and_public_sharing() {
        let documents = InMemoryDocumentRepository::default();
        let access = InMemoryAccessRepository::default();
        let actor = UserId::new();

        let result = create_starter_workspace(&documents, &access, actor, "admin")
            .await
            .unwrap();

        let index = documents
            .get_document_summary(result.index_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(index.properties["content_type"], json!(INDEX_CONTENT_TYPE));

        let loaded = documents
            .load_document(result.index_id)
            .await
            .unwrap()
            .unwrap();
        let snapshot = loaded.document.snapshot().unwrap();
        let tree = snapshot.sections["tree"].as_str().unwrap();
        assert!(tree.contains(PROJECTS_FOLDER));
        assert!(tree.contains(RESOURCES_FOLDER));

        let welcome = documents
            .get_document_summary(result.welcome_page_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(welcome.properties["folder"], json!(WORKSPACE_FOLDER));
        assert_eq!(welcome.properties["title"], json!("👋 Welcome to planrs"));
        assert_eq!(welcome.properties["Status"]["value"], json!("Ready"));

        let pages = documents
            .list_documents(
                None,
                100,
                &BTreeMap::from([("content_type".into(), PAGE_CONTENT_TYPE.into())]),
                false,
            )
            .await
            .unwrap();
        // Ten pages, six checklist lists (one per checklist block), their
        // twenty entries, and seven canvas objects.
        assert_eq!(pages.len(), 43);

        let public_relations = access
            .list_subject_relations(&SubjectId::public())
            .await
            .unwrap();
        assert!(public_relations.iter().any(|relation| {
            relation.object_type == "folder"
                && relation.object_id.as_str() == RESOURCES_FOLDER
                && relation.relation == "viewer"
        }));

        let admin_relations = access
            .list_subject_relations(&SubjectId::role("admin"))
            .await
            .unwrap();
        assert!(admin_relations.iter().any(|relation| {
            relation.object_type == "system"
                && relation.object_id.as_str() == crate::auth::WORKSPACE_SYSTEM
                && relation.relation == "admin"
        }));
    }

    #[tokio::test]
    async fn seeded_pages_render_references_and_public_view_access() {
        let documents = InMemoryDocumentRepository::default();
        let access = InMemoryAccessRepository::default();
        let actor = UserId::new();

        create_starter_workspace(&documents, &access, actor, "admin")
            .await
            .unwrap();

        let pages = documents
            .list_documents(
                None,
                100,
                &BTreeMap::from([("content_type".into(), PAGE_CONTENT_TYPE.into())]),
                false,
            )
            .await
            .unwrap();
        let page_docs = pages
            .iter()
            .filter(|page| page.properties.get("parent").is_none())
            .collect::<Vec<_>>();
        let titles = page_docs
            .iter()
            .map(|page| {
                (
                    page.properties["title"].as_str().unwrap().to_string(),
                    page.id,
                )
            })
            .collect::<BTreeMap<_, _>>();

        assert_eq!(
            titles.keys().cloned().collect::<BTreeSet<_>>(),
            BTreeSet::from([
                "👋 Welcome to planrs".to_string(),
                "🧭 Feature tour".to_string(),
                "📚 Project hub".to_string(),
                "🚀 Launch checklist".to_string(),
                "📊 Release tracker".to_string(),
                "🌐 Shared resources".to_string(),
                "🔒 Read-only checklist".to_string(),
                "🔒 Read-only table entry".to_string(),
                "🔐 Private notes".to_string(),
                "🧪 All features".to_string(),
            ])
        );

        let known_ids = pages
            .iter()
            .map(|page| page.id.to_string())
            .collect::<BTreeSet<_>>();
        let summary = |id: &str| {
            pages
                .iter()
                .find(|page| page.id.to_string() == id)
                .unwrap_or_else(|| panic!("seeded document {id}"))
        };
        let mut refs_by_title = BTreeMap::new();
        let mut snapshots = BTreeMap::new();
        let mut checklist_entries = BTreeMap::new();
        let mut views = Vec::new();

        for page in &page_docs {
            let title = page.properties["title"].as_str().unwrap().to_string();
            let loaded = documents.load_document(page.id).await.unwrap().unwrap();
            let snapshot = loaded.document.snapshot().unwrap();
            assert_eq!(snapshot.shape.as_ref().unwrap().name, "page");

            let mut section_ids = BTreeSet::new();
            for section in &snapshot.blocks {
                let id = section["id"].as_str().unwrap();
                assert!(section_ids.insert(id.to_string()), "duplicate section id");
                let kind = section["type"].as_str().unwrap();
                assert!(
                    matches!(
                        kind,
                        "heading" | "text" | "checklist" | "view" | "table" | "canvas"
                    ),
                    "unexpected section type {kind}"
                );
                if kind == "view" {
                    views.push((page.id, section.clone()));
                }
                if kind != "checklist" {
                    continue;
                }
                // DR-0034: every checklist block names a list of its own,
                // a part of the page whose entries are parts of the list.
                let list_id = section["checklist"]["$ref"]
                    .as_str()
                    .expect("checklist block names its list");
                let list = summary(list_id);
                assert_eq!(list.properties["parent"], json!(page.id));
                let list_snapshot = documents
                    .load_document(list.id)
                    .await
                    .unwrap()
                    .unwrap()
                    .document
                    .snapshot()
                    .unwrap();
                let mut entries = Vec::new();
                for entry in list_snapshot.sections["checklist"].as_array().unwrap() {
                    assert_eq!(
                        entry["properties"],
                        json!({ "label": "title", "done": "done" })
                    );
                    let item = summary(entry["$ref"].as_str().unwrap());
                    assert_eq!(item.properties["parent"], json!(list.id));
                    let properties = documents
                        .load_document(item.id)
                        .await
                        .unwrap()
                        .unwrap()
                        .document
                        .snapshot()
                        .unwrap()
                        .properties;
                    entries.push((properties["title"].clone(), properties["done"].clone()));
                }
                assert!(
                    checklist_entries.insert(id.to_string(), entries).is_none(),
                    "duplicate checklist block id"
                );
            }
            assert!(
                snapshot
                    .sections
                    .get("checklist")
                    .and_then(Value::as_array)
                    .is_none_or(Vec::is_empty),
                "{title} keeps its entries in its checklist blocks' lists"
            );

            let mut strings = Vec::new();
            collect_strings(&Value::Array(snapshot.blocks.clone()), &mut strings);
            collect_strings(
                &Value::Array(snapshot.sections.values().cloned().collect()),
                &mut strings,
            );
            let refs = strings
                .iter()
                .flat_map(|value| references(value))
                .collect::<Vec<_>>();
            for (id, _, _) in &refs {
                assert!(known_ids.contains(id), "reference to unknown document {id}");
            }
            refs_by_title.insert(title, refs);
            snapshots.insert(page.id, snapshot);
        }

        for (source, target, property) in [
            ("👋 Welcome to planrs", "🧭 Feature tour", "title"),
            ("👋 Welcome to planrs", "📚 Project hub", "title"),
            ("👋 Welcome to planrs", "🚀 Launch checklist", "title"),
            ("👋 Welcome to planrs", "📊 Release tracker", "title"),
            ("👋 Welcome to planrs", "🌐 Shared resources", "title"),
            ("👋 Welcome to planrs", "🧪 All features", "title"),
            ("👋 Welcome to planrs", "📚 Project hub", "Status"),
            ("🧭 Feature tour", "🚀 Launch checklist", "title"),
            ("🧭 Feature tour", "🧪 All features", "title"),
            ("📚 Project hub", "🧭 Feature tour", "title"),
            ("🧪 All features", "🔒 Read-only checklist", "title"),
            ("🧪 All features", "🔐 Private notes", "title"),
        ] {
            let target_id = titles[target].to_string();
            assert!(
                refs_by_title[source].iter().any(|(id, _, referenced)| {
                    id == &target_id && referenced.as_deref() == Some(property)
                }),
                "{source} should reference {target} ({property})"
            );
        }

        let welcome = snapshots[&titles["👋 Welcome to planrs"]]
            .properties
            .clone();
        assert_eq!(
            welcome["Related page"]["value"]["$ref"],
            json!(titles["📚 Project hub"].to_string())
        );
        assert_eq!(welcome["Owner"]["value"]["$user"], json!(actor.to_string()));

        // DR-0034: a view names one block of another page, never a view.
        let block_of = |page: DocumentId, block: &str| {
            snapshots[&page]
                .blocks
                .iter()
                .find(|section| section["id"] == json!(block))
                .cloned()
        };
        let view_target = |view: &Value| {
            let source = view["view"]["$ref"].as_str().expect("view names a page");
            let block = view["view"]["block"].as_str().expect("view names a block");
            let source = titles
                .values()
                .copied()
                .find(|id| id.to_string() == source)
                .expect("view source is a seeded page");
            let target = block_of(source, block).expect("view target block exists");
            (source, target)
        };
        assert!(!views.is_empty());
        for (page, view) in &views {
            assert!(view["view"].get("section").is_none());
            let (source, target) = view_target(view);
            assert_ne!(&source, page, "a view shows another page's block");
            assert_ne!(target["type"], json!("view"), "a view never targets a view");
        }
        let views_on = |page: DocumentId| {
            views
                .iter()
                .filter(|(id, _)| *id == page)
                .map(|(_, view)| view_target(view))
                .collect::<Vec<_>>()
        };

        let launch = titles["🚀 Launch checklist"];
        let launch_checklist = snapshots[&launch]
            .blocks
            .iter()
            .find(|section| section["type"] == json!("checklist"))
            .expect("launch checklist block");
        assert_eq!(
            checklist_entries[launch_checklist["id"].as_str().unwrap()],
            [
                ("Ship the generic page-section model", true),
                ("Verify offline edits replay", true),
                ("Review sharing rules", false),
                ("Publish the demo workspace", false),
            ]
            .map(|(label, done)| (json!(label), json!(done)))
        );
        assert_eq!(
            views_on(titles["📚 Project hub"]),
            [(launch, launch_checklist.clone())],
            "the project hub views the launch checklist block"
        );

        let tracker = &snapshots[&titles["📊 Release tracker"]];
        let table = tracker
            .blocks
            .iter()
            .find(|section| section["type"] == json!("table"))
            .expect("release tracker table section");
        let cells = table["table"]["cells"].as_object().unwrap();
        assert!(!cells.is_empty());
        for cell in cells.values() {
            let target = cell["$ref"].as_str().unwrap();
            assert!(known_ids.contains(target));
        }

        let gallery = &snapshots[&titles["🧪 All features"]];
        let gallery_id = titles["🧪 All features"];
        let read_only_checklist = titles["🔒 Read-only checklist"];
        let read_only_entry = titles["🔒 Read-only table entry"];
        let private_notes = titles["🔐 Private notes"];
        // FR-SEED-004: the gallery views the read-only checklist page's
        // checklist, table, and text blocks.
        let gallery_views = views_on(gallery_id);
        assert_eq!(
            gallery_views.len(),
            3,
            "gallery needs a checklist, a table, and a text view"
        );
        for kind in ["checklist", "table", "text"] {
            assert!(
                gallery_views.iter().any(|(source, target)| {
                    *source == read_only_checklist && target["type"] == json!(kind)
                }),
                "gallery views the read-only checklist page's {kind} block"
            );
        }
        let gallery_table = gallery
            .blocks
            .iter()
            .find(|section| section["type"] == json!("table"))
            .expect("gallery local table");
        let rows = gallery_table["table"]["rows"].as_array().unwrap();
        assert!(rows.iter().any(|row| row["$ref"] == json!(read_only_entry)));
        assert!(rows.iter().any(|row| row["$ref"] == json!(private_notes)));
        assert!(
            gallery
                .blocks
                .iter()
                .any(|section| section["type"] == json!("checklist"))
        );
        assert_eq!(
            gallery.properties["Tags"]["value"],
            json!(["views", "tags", "tables", "checklists", "read-only"])
        );
        assert_eq!(
            gallery.properties["Related pages"]["value"],
            json!([
                { "$ref": read_only_checklist },
                { "$ref": read_only_entry },
            ])
        );

        // FR-SEED-008
        let canvases = gallery
            .blocks
            .iter()
            .filter(|section| section["type"] == json!("canvas"))
            .collect::<Vec<_>>();
        assert_eq!(canvases.len(), 1, "gallery needs exactly one canvas block");
        let canvas = canvases[0];
        assert_eq!(gallery.blocks.last(), Some(canvas));
        assert_eq!(
            views_on(titles["🧭 Feature tour"]),
            [(gallery_id, canvas.clone())],
            "the feature tour views the gallery canvas"
        );
        assert_eq!(canvas["canvas"]["height"], json!(420));
        let objects = canvas["canvas"]["objects"].as_array().unwrap();
        assert_eq!(objects.len(), 7);
        let mut shapes = BTreeSet::new();
        let mut referenced_texts = Vec::new();
        let mut shape_ids = BTreeSet::new();
        let mut arrows = Vec::new();
        let mut dashed_sharp_boxes = 0;
        for object in objects {
            let id = object["$ref"].as_str().unwrap();
            let summary = pages
                .iter()
                .find(|page| page.id.to_string() == id)
                .expect("canvas object document");
            assert_eq!(summary.properties["parent"], json!(gallery_id));
            assert_eq!(summary.properties["content_type"], json!(PAGE_CONTENT_TYPE));
            let loaded = documents.load_document(summary.id).await.unwrap().unwrap();
            let properties = loaded.document.snapshot().unwrap().properties;
            assert_eq!(properties["source"], canvas["id"]);
            assert_eq!(properties["title"], json!(""));
            assert_eq!(properties["stroke_width"]["type"], json!("integer"));
            for key in ["fill", "stroke"] {
                if let Some(color) = properties.get(key) {
                    assert_eq!(color["type"], json!("color"), "{key} of {id}");
                }
            }
            if properties["shape"]["value"] == json!("arrow") {
                arrows.push(properties);
                continue;
            }
            shape_ids.insert(id.to_string());
            if properties.get("stroke_style") == Some(&canvas_string("dashed"))
                && properties.get("corner") == Some(&canvas_string("sharp"))
            {
                dashed_sharp_boxes += 1;
            }
            for key in ["x", "y", "width", "height"] {
                assert_eq!(properties[key]["type"], json!("float"));
            }
            shapes.insert(properties["shape"]["value"].as_str().unwrap().to_string());
            if properties["text"]["type"] == json!("reference") {
                referenced_texts.push(properties["text"]["value"].clone());
            }
        }
        assert_eq!(dashed_sharp_boxes, 1);
        assert_eq!(arrows.len(), 2);
        let mut bent_arrows = 0;
        for arrow in &arrows {
            for key in ["start", "end"] {
                assert_eq!(arrow[key]["type"], json!("reference"));
                let target = arrow[key]["value"]["$ref"].as_str().unwrap();
                assert!(shape_ids.contains(target), "arrow {key} joins a shape");
            }
            assert_ne!(arrow["start"]["value"], arrow["end"]["value"]);
            assert_eq!(arrow["points"]["type"], json!("list"));
            assert_eq!(arrow["points"]["item_type"], json!("float"));
            let points = arrow["points"]["value"].as_array().unwrap();
            assert_eq!(points.len() % 2, 0);
            if !points.is_empty() {
                bent_arrows += 1;
            }
        }
        assert_eq!(bent_arrows, 1);
        assert_eq!(
            shapes,
            BTreeSet::from(["rectangle", "ellipse", "diamond", "text"].map(String::from))
        );
        assert_eq!(referenced_texts.len(), 1);
        assert_eq!(referenced_texts[0]["property"], json!("title"));
        assert_eq!(referenced_texts[0]["$ref"], json!(read_only_checklist));

        let public_relations = access
            .list_subject_relations(&SubjectId::public())
            .await
            .unwrap();
        for id in [&read_only_checklist, &read_only_entry] {
            assert!(public_relations.iter().any(|relation| {
                relation.object_type == "document"
                    && relation.object_id.as_str() == id.to_string()
                    && relation.relation == "viewer"
            }));
        }
        let public_control = AccessControl::new(
            Role::Public,
            public_relations,
            pages
                .iter()
                .map(|page| DocumentMeta::from_properties(page.id, &page.properties)),
        );
        let shared = titles["🌐 Shared resources"];
        assert!(public_control.can_read_document_id(shared));
        assert!(!public_control.can_write_document_id(shared));
        assert!(public_control.can_read_document_id(gallery_id));
        assert!(!public_control.can_write_document_id(gallery_id));
        assert!(public_control.can_read_document_id(read_only_checklist));
        assert!(!public_control.can_write_document_id(read_only_checklist));
        assert!(public_control.can_read_document_id(read_only_entry));
        assert!(!public_control.can_write_document_id(read_only_entry));
        assert!(!public_control.can_read_document_id(private_notes));
        assert!(!public_control.can_read_document_id(titles["👋 Welcome to planrs"]));
    }
}
