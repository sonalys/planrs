//! Starter workspace data.
//!
//! Onboarding creates the demo workspace once, on the server, so every client
//! opens the same documents without racing to seed them from the browser.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::{
    crdt::{CrdtDocument, SectionType, SetSection},
    ports::repository::{
        AccessRepository, DocumentId, DocumentRepository, DocumentSummary, SubjectId, UserId,
        UserRepository,
    },
};

pub const WORKSPACE_FOLDER: &str = "workspace";

/// Baseline roles created by the seed. New roles can be added here without
/// touching the authorization or sharing code.
const SEEDED_ROLES: &[(&str, bool)] = &[("admin", true), ("member", false)];
const PROJECTS_FOLDER: &str = "workspace/projects";
const RESOURCES_FOLDER: &str = "workspace/resources";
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

enum ChecklistSpec {
    Hidden,
    Items(Vec<(&'static str, bool)>),
    Linked(DocumentId, &'static str),
}

struct PageSpec<'a> {
    folder: &'a str,
    title: &'a str,
    icon: &'a str,
    sections: Vec<Value>,
    checklist: ChecklistSpec,
    user_properties: Map<String, Value>,
}

/// Idempotently creates the workspace roles before any user references them.
pub async fn seed_roles(users: &dyn UserRepository) -> Result<(), String> {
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
) -> Result<SeedResult, String> {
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
    async fn run(&self) -> Result<SeedResult, String> {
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

        let launch = self
            .create_page(PageSpec {
                folder: PROJECTS_FOLDER,
                title: "Launch checklist",
                icon: "🚀",
                sections: vec![
                    text("<p>This page owns the checklist that the <strong>Project hub</strong> renders as a live view. Toggle an item here or on the hub and both pages stay in sync.</p>"),
                    checklist_section(),
                ],
                checklist: ChecklistSpec::Items(vec![
                    ("Ship the generic page-section model", true),
                    ("Verify offline edits replay", true),
                    ("Review sharing rules", false),
                    ("Publish the demo workspace", false),
                ]),
                user_properties: properties(json!({
                    "Status": { "type": "string", "value": "In progress" },
                    "Due": { "type": "date", "value": "2026-12-15" },
                })),
            })
            .await?;

        let tour_intro = format!(
            "<p>Every block is a generic <code>page_sections</code> entry addressed by id. Use the <strong>+</strong> handle beside a block to add another, or drag the handle to reorder. This page links to the {}.</p>",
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
                    text("<p>The Project hub does not own its checklist. It renders a <strong>view</strong> of the Launch checklist page, so both stay in sync. Add one with <code>/view</code> at the start of a new block and choose its source. The same page model supports other view content types.</p>"),
                    heading(2, "References and mentions"),
                    text("<p>Type <code>#</code> in a text block to insert a reference to a page, a section, or a property. Type <code>@</code> to mention a workspace member, or <code>@me</code> to tag yourself. Labels resolve live and redact when the target is not readable.</p>"),
                    heading(2, "Offline first"),
                    text("<p>Disconnect the network, type an edit, then reconnect. The pending Yrs update replays over the shared WebSocket and the server acknowledges it.</p>"),
                    checklist_section(),
                ],
                checklist: ChecklistSpec::Items(vec![
                    ("Read the page-section model", true),
                    ("Insert a reference with #", false),
                    ("Reorder a block with its handle", false),
                ]),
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
                sections: vec![text(&project_intro), view_section()],
                checklist: ChecklistSpec::Linked(launch.id, "checklist"),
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
                    table_section(json!({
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
                checklist: ChecklistSpec::Hidden,
                user_properties: Map::new(),
            })
            .await?;

        let private_notes = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "Private notes",
                icon: "🔒",
                sections: vec![
                    text("<p>This page lives in a publicly shared folder but is <strong>private</strong>. Only its owner can read it, regardless of folder access. Open it as a guest to see the reference redact.</p>"),
                    checklist_section(),
                ],
                checklist: ChecklistSpec::Items(vec![
                    ("Confirm the private page stays hidden", false),
                    ("Ask the owner for access", false),
                ]),
                user_properties: properties(json!({
                    "Visibility": { "type": "string", "value": "Owner only" },
                })),
            })
            .await?;
        self.documents
            .update_document_properties(private_notes.id, &json!({ "private": true }))
            .await?;

        let shared_intro = format!(
            "<p>This page lives in a folder shared with <strong>anyone who has the link</strong>. The {} page in the same folder is private, so guests see it as <em>Redacted</em>.</p>",
            reference(private_notes.id, "🔒 Private notes", None),
        );
        let shared = self
            .create_page(PageSpec {
                folder: RESOURCES_FOLDER,
                title: "Shared resources",
                icon: "🌐",
                sections: vec![text(&shared_intro), checklist_section()],
                checklist: ChecklistSpec::Items(vec![
                    ("Open this page through its public link", false),
                    ("Compare it with Private notes as a guest", false),
                ]),
                user_properties: properties(json!({
                    "Visibility": { "type": "string", "value": "Anyone with the link" },
                })),
            })
            .await?;

        let welcome_intro = format!(
            "<p>This workspace shows the full page model: generic sections, live views, typed properties, references, offline editing, and ReBAC sharing. Start with the {} or open the {}.</p><p>The Project hub is currently {} and its checklist is a live view of the {}.</p>",
            reference(tour.id, "🧭 Feature tour", None),
            reference(project.id, "📚 Project hub", None),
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
                        "<ul><li>Type <code>/</code> in a new block to add a heading, a checklist, or a table.</li><li>Type <code>@</code> to mention a teammate, or <code>@me</code> to tag yourself.</li><li>Select text to format it or insert a link.</li><li>Toggle a checklist item and watch the linked view update.</li><li>Open the {} to see table cells linking properties from different documents.</li><li>Open the {} page through its public link.</li><li>Compare it with {} while signed out.</li></ul>",
                        reference(tracker.id, "📊 Release tracker", None),
                        reference(shared.id, "🌐 Shared resources", None),
                        reference(private_notes.id, "🔒 Private notes", None),
                    )),
                    heading(2, "Sharing model"),
                    text("<p>The <strong>Resources</strong> folder is shared with anyone who has the link. <strong>Private notes</strong> opts out of that inheritance. Everything else is workspace-only. Access checks run in the WASM ReBAC core offline and on the server online.</p>"),
                    checklist_section(),
                ],
                checklist: ChecklistSpec::Items(vec![
                    ("Open the Feature tour from the sidebar", false),
                    ("Toggle a checklist item", false),
                    ("Open the Related page property", false),
                    ("Insert a reference with #", false),
                    ("Select text to format it", true),
                ]),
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

    async fn create_page(&self, spec: PageSpec<'_>) -> Result<DocumentSummary, String> {
        let page = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "folder": spec.folder,
            }))
            .await?;

        let checklist = match spec.checklist {
            ChecklistSpec::Hidden => None,
            ChecklistSpec::Items(items) => {
                let mut references = Vec::with_capacity(items.len());
                for (label, done) in items {
                    references.push(self.create_checklist_item(label, done, page.id).await?);
                }
                Some(Value::Array(references))
            }
            ChecklistSpec::Linked(id, section) => Some(json!([
                { "$ref": id.to_string(), "section": section }
            ])),
        };

        let mut document = CrdtDocument::new();
        document
            .define_shape(
                "page".to_string(),
                BTreeMap::from([
                    ("checklist".to_string(), SectionType::Array),
                    ("scratch".to_string(), SectionType::String),
                ]),
            )
            .map_err(|error| error.to_string())?;
        document
            .set_property("title", json!(page_name(spec.title, spec.icon)))
            .map_err(|error| error.to_string())?;
        for (key, value) in spec.user_properties {
            document
                .set_property(&key, value)
                .map_err(|error| error.to_string())?;
        }
        document
            .set_page_sections(Value::Array(spec.sections))
            .map_err(|error| error.to_string())?;
        if let Some(checklist) = checklist {
            document
                .set_section(&SetSection {
                    section: "checklist".to_string(),
                    value: checklist,
                })
                .map_err(|error| error.to_string())?;
        }
        self.append(&page.id, document).await?;
        Ok(page)
    }

    async fn create_checklist_item(
        &self,
        label: &str,
        done: bool,
        parent_id: DocumentId,
    ) -> Result<Value, String> {
        let item = self
            .documents
            .create_document(&json!({
                "content_type": PAGE_CONTENT_TYPE,
                "parent": parent_id.to_string(),
            }))
            .await?;
        let mut document = CrdtDocument::new();
        for (key, value) in [
            ("title", json!(label)),
            ("done", json!(done)),
            ("checklist_created", json!(true)),
        ] {
            document
                .set_property(key, value)
                .map_err(|error| error.to_string())?;
        }
        self.append(&item.id, document).await?;
        Ok(json!({
            "$ref": item.id.to_string(),
            "properties": { "label": "title", "done": "done" }
        }))
    }

    async fn set_properties(
        &self,
        id: DocumentId,
        user_properties: Map<String, Value>,
    ) -> Result<(), String> {
        let mut document = CrdtDocument::new();
        for (key, value) in user_properties {
            document
                .set_property(&key, value)
                .map_err(|error| error.to_string())?;
        }
        self.append(&id, document).await
    }

    async fn create_index(&self) -> Result<DocumentSummary, String> {
        let index = self
            .documents
            .create_document(&json!({ "content_type": INDEX_CONTENT_TYPE }))
            .await?;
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
        document
            .define_shape(
                "workspace-index".to_string(),
                BTreeMap::from([
                    ("title".to_string(), SectionType::String),
                    ("tree".to_string(), SectionType::String),
                    ("scratch".to_string(), SectionType::String),
                ]),
            )
            .map_err(|error| error.to_string())?;
        for (section, value) in [
            ("title", Value::String("planrs".to_string())),
            (
                "tree",
                Value::String(
                    serde_json::to_string_pretty(&tree).map_err(|error| error.to_string())?,
                ),
            ),
            ("scratch", Value::String(String::new())),
        ] {
            document
                .set_section(&SetSection {
                    section: section.to_string(),
                    value,
                })
                .map_err(|error| error.to_string())?;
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

    async fn append(&self, id: &DocumentId, document: CrdtDocument) -> Result<(), String> {
        document.validate().map_err(|error| error.to_string())?;
        self.documents
            .append_update(*id, self.actor_id, &document.encode_state())
            .await?
            .map(|_| ())
            .ok_or_else(|| format!("Seeded document {id} disappeared"))
    }
}

fn properties(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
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

fn heading(level: u8, value: &str) -> Value {
    json!({
        "id": new_id(),
        "type": "heading",
        "level": level,
        "value": value,
    })
}

fn text(value: &str) -> Value {
    json!({
        "id": new_id(),
        "type": "text",
        "value": value,
    })
}

fn checklist_section() -> Value {
    json!({ "id": new_id(), "type": "checklist" })
}

fn view_section() -> Value {
    json!({ "id": new_id(), "type": "view" })
}

fn table_section(table: Value) -> Value {
    json!({ "id": new_id(), "type": "table", "table": table })
}

fn reference(id: DocumentId, label: &str, property: Option<&str>) -> String {
    let property = property.unwrap_or("title");
    format!(
        "<span data-doc-ref=\"{id}\" data-doc-property=\"{property}\" class=\"document-reference\">{label}</span>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::repository::{InMemoryAccessRepository, InMemoryDocumentRepository};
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
        assert_eq!(pages.len(), 23);

        let public_relations = access
            .list_subject_relations(&SubjectId::public())
            .await
            .unwrap();
        assert!(public_relations.iter().any(|relation| {
            relation.object_type == "folder"
                && relation.object_id.as_str() == RESOURCES_FOLDER
                && relation.relation == "viewer"
        }));
        let private_notes = pages
            .iter()
            .find(|page| page.properties["title"] == json!("🔒 Private notes"))
            .unwrap();
        assert_eq!(private_notes.properties["private"], json!(true));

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
                "🔒 Private notes".to_string(),
            ])
        );

        let known_ids = pages
            .iter()
            .map(|page| page.id.to_string())
            .collect::<BTreeSet<_>>();
        let mut refs_by_title = BTreeMap::new();
        let mut snapshots = BTreeMap::new();

        for page in &page_docs {
            let title = page.properties["title"].as_str().unwrap().to_string();
            let loaded = documents.load_document(page.id).await.unwrap().unwrap();
            let snapshot = loaded.document.snapshot().unwrap();
            assert_eq!(snapshot.shape.as_ref().unwrap().name, "page");

            let mut section_ids = BTreeSet::new();
            for section in &snapshot.page_sections {
                let id = section["id"].as_str().unwrap();
                assert!(section_ids.insert(id.to_string()), "duplicate section id");
                let kind = section["type"].as_str().unwrap();
                assert!(
                    matches!(kind, "heading" | "text" | "checklist" | "view" | "table"),
                    "unexpected section type {kind}"
                );
            }

            let mut strings = Vec::new();
            collect_strings(&Value::Array(snapshot.page_sections.clone()), &mut strings);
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
            ("👋 Welcome to planrs", "🔒 Private notes", "title"),
            ("👋 Welcome to planrs", "📚 Project hub", "Status"),
            ("🧭 Feature tour", "🚀 Launch checklist", "title"),
            ("📚 Project hub", "🧭 Feature tour", "title"),
            ("🌐 Shared resources", "🔒 Private notes", "title"),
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

        let project = &snapshots[&titles["📚 Project hub"]];
        let linked = project.sections["checklist"].as_array().unwrap();
        assert_eq!(linked.len(), 1);
        assert_eq!(
            linked[0]["$ref"],
            json!(titles["🚀 Launch checklist"].to_string())
        );
        assert_eq!(linked[0]["section"], json!("checklist"));

        let tracker = &snapshots[&titles["📊 Release tracker"]];
        let table = tracker
            .page_sections
            .iter()
            .find(|section| section["type"] == json!("table"))
            .expect("release tracker table section");
        let cells = table["table"]["cells"].as_object().unwrap();
        assert!(!cells.is_empty());
        for cell in cells.values() {
            let target = cell["$ref"].as_str().unwrap();
            assert!(known_ids.contains(target));
        }

        let public_relations = access
            .list_subject_relations(&SubjectId::public())
            .await
            .unwrap();
        let public_control = AccessControl::new(
            Role::Public,
            public_relations,
            pages
                .iter()
                .map(|page| DocumentMeta::from_properties(page.id, &page.properties)),
        );
        let shared = titles["🌐 Shared resources"];
        let private = titles["🔒 Private notes"];
        assert!(public_control.can_read_document_id(shared));
        assert!(!public_control.can_write_document_id(shared));
        assert!(!public_control.can_read_document_id(private));
        assert!(!public_control.can_write_document_id(private));
        assert!(!public_control.can_read_document_id(titles["👋 Welcome to planrs"]));
    }
}
