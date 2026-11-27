use rand::distr::{Alphanumeric, SampleString};
use std::sync::Arc;

use tracing::{debug, error, info};

use crate::{
    ports,
    ports::repository::SubjectId,
    seed::{self, WORKSPACE_FOLDER},
};

pub struct Onboarding {
    user_repository: Arc<dyn ports::repository::UserRepository>,
    onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
    document_repository: Arc<dyn ports::repository::DocumentRepository>,
    access_repository: Arc<dyn ports::repository::AccessRepository>,
}

#[bon::bon]
impl Onboarding {
    #[builder]
    pub fn new(
        user_repository: Arc<dyn ports::repository::UserRepository>,
        onboarding_repository: Arc<dyn ports::repository::OnboardingRepository>,
        document_repository: Arc<dyn ports::repository::DocumentRepository>,
        access_repository: Arc<dyn ports::repository::AccessRepository>,
    ) -> Self {
        Self {
            user_repository,
            onboarding_repository,
            document_repository,
            access_repository,
        }
    }

    #[tracing::instrument(name = "onboarding", skip(self))]
    pub async fn run(&self) -> Result<bool, String> {
        match self.onboarding_repository.is_onboarding_complete().await {
            Ok(true) => {
                debug!("Onboarding is already complete");
                Ok(false)
            }
            Ok(false) => {
                info!("Onboarding is not complete, proceeding with onboarding process");

                if let Err(error) = seed::seed_roles(self.user_repository.as_ref()).await {
                    error!("Failed to seed workspace roles: {}", error);
                    return Err(format!("Failed to seed workspace roles: {error}"));
                }

                let random_username = Alphanumeric.sample_string(&mut rand::rng(), 5);
                let random_password = Alphanumeric.sample_string(&mut rand::rng(), 5);

                let user = ports::repository::User::builder()
                    .username(random_username)
                    .password(random_password.clone())
                    .build()
                    .with_role("admin");

                match self.user_repository.create_user(&user).await {
                    Ok(_) => {
                        info!(
                            target: "audit",
                            event = "user.created",
                            actor_id = "system",
                            user_id = %user.id,
                            username = user.username.clone(),
                            role = "admin",
                            password = random_password.clone(),
                            "Created onboarding user",
                        );

                        let workspace_subject = SubjectId::user(user.id);
                        if let Err(error) = self
                            .access_repository
                            .set_relation(&workspace_subject, "folder", WORKSPACE_FOLDER, "viewer")
                            .await
                        {
                            error!(
                                "Failed to grant onboarding user workspace access: {}",
                                error
                            );
                            return Err(format!(
                                "Failed to grant onboarding user workspace access: {error}"
                            ));
                        }
                        info!(
                            target: "audit",
                            event = "access.relation_set",
                            actor_id = "system",
                            subject_id = %workspace_subject,
                            object_type = "folder",
                            object_id = WORKSPACE_FOLDER,
                            relation = "viewer",
                            reason = "onboarding",
                            "Granted onboarding user workspace access",
                        );

                        match seed::create_starter_workspace(
                            self.document_repository.as_ref(),
                            self.access_repository.as_ref(),
                            user.id,
                            &user.username,
                        )
                        .await
                        {
                            Ok(result) => {
                                info!(
                                    target: "audit",
                                    event = "workspace.seeded",
                                    actor_id = %user.id,
                                    index_id = %result.index_id,
                                    welcome_page_id = %result.welcome_page_id,
                                    "Seeded starter workspace",
                                );
                            }
                            Err(error) => {
                                error!("Failed to seed starter workspace: {}", error);
                                return Err(format!("Failed to seed starter workspace: {error}"));
                            }
                        }

                        Ok(true)
                    }
                    Err(e) => {
                        error!("Failed to create user: {}", e);
                        Err(format!("Failed to create user: {}", e))
                    }
                }
            }
            Err(e) => {
                error!("Error checking onboarding status: {}", e);
                Err(format!("Error checking onboarding status: {}", e))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeMap, sync::Arc};

    use super::*;
    use crate::{
        adapters::repository::{
            InMemoryAccessRepository, InMemoryDocumentRepository, InMemoryOnboardingRepository,
            InMemoryUserRepository,
        },
        ports::repository::{AccessRepository, DocumentRepository, UserRepository},
    };

    // Requirement: on a fresh database, onboarding creates a bootstrap admin,
    // seeds the demo workspace on the server, and logs the generated
    // credentials once. The app logs must be protected.
    #[tokio::test]
    async fn onboarding_creates_an_admin_and_seeds_the_workspace() {
        let users = Arc::new(InMemoryUserRepository::new());
        let documents = Arc::new(InMemoryDocumentRepository::default());
        let access = Arc::new(InMemoryAccessRepository::default());

        let onboarding = Onboarding::builder()
            .user_repository(users.clone())
            .onboarding_repository(Arc::new(InMemoryOnboardingRepository::new()))
            .document_repository(documents.clone())
            .access_repository(access.clone())
            .build();

        assert!(onboarding.run().await.unwrap());

        let users = users.list_users().await.unwrap();
        assert_eq!(users.len(), 1);
        assert_eq!(users[0].role, "admin");

        let indexes = documents
            .list_documents(
                None,
                1,
                &BTreeMap::from([("content_type".into(), "workspace-index".into())]),
                false,
            )
            .await
            .unwrap();
        assert_eq!(indexes.len(), 1);

        let relations = access
            .list_subject_relations(&SubjectId::user(users[0].id))
            .await
            .unwrap();
        assert!(relations.iter().any(|relation| {
            relation.object_type == "folder"
                && relation.object_id.as_str() == WORKSPACE_FOLDER
                && relation.relation == "viewer"
        }));
    }
}
