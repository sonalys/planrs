# Member Profile Specification

Status: implemented (2026-12-12)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the member profile view, and the account section a signed-in member
gets on their own profile to change their username and password. Server
authorization for these changes, member management by administrators, and the
profile route shape are out of scope.

Implemented by: `UserProfile.svelte`, `AccountSettings.svelte`,
`SettingsPage.svelte` (`settings/SettingsGeneralTab.svelte`,
`settings/SettingsOfflineTab.svelte`, `settings/SettingsInvitationsTab.svelte`,
`settings/SettingsMembersTab.svelte`), `Sidebar.svelte` (`SidebarFooter.svelte`),
`MemberAvatar.svelte`, `users.ts`, and the profile orchestration in
`web/src/lib/app/workspace/members.svelte.ts`, `auth.svelte.ts`, and `App.svelte`; the
tagged list by `userMentions` in `web/src/lib/api/workspaceSocket.ts` (the
server's `userMentions` online, the device's `mentions` store in `offline.ts`
offline) and `user_mentions` in `src/services/workspace.rs` (DR-0061); the
commented list by `userComments` in `web/src/lib/api/workspaceSocket.ts` (the
server's `userComments` online, the device's `commenters` store in
`offline.ts` offline) and `user_comments` in `src/services/workspace.rs`
(DR-0100).

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-MEMBER-001` lets a user update their own profile),
[oidc.spec.md](../../../../../src/controller/oidc.spec.md) (names and
pictures from single sign-on),
[router.spec.md](../../navigation/router.spec.md) (routes), and
[accessibility.spec.md](../common/accessibility.spec.md) (signed-out forms).

## Actors

- **Member** — a signed-in user viewing a profile.
- **Profile owner** — a member viewing their own profile.

## Definitions

- **Own profile** — the profile whose member is the signed-in user.
- **Account section** — the part of the own profile that shows the username,
  groups, and password controls.
- **Change form** — the form revealed in place by a **Change** control in the
  account section.

## Functional requirements

### Profile view

- **FR-PROFILE-001** When a member opens a profile, the system shall show that
  member's name and two lists: the pages they recently edited and the pages
  they created.
- **FR-PROFILE-002** When a member activates an entry in any list of a
  profile, the system shall open that page.
- **FR-PROFILE-005** When a member opens a profile, the system shall also
  list the documents that tag the profile's member, most recently tagged
  first, leaving out documents in trash and documents the viewing member may
  not read, and shall show when each tagged them.
- **FR-PROFILE-006** While the device is offline, the tagged list shall show
  the documents the device holds that tag the profile's member and that the
  viewing member may read, most recently tagged first as the device saw them,
  and shall say there are none rather than fail when it holds none.
- **FR-PROFILE-007** When a member opens a profile, the system shall also
  list the documents where the profile's member has commented, most recently
  recorded first, leaving out documents in trash and documents the viewing
  member may not read, and shall show when each was recorded.
- **FR-PROFILE-008** While the device is offline, the commented list shall
  show the documents the device holds where the profile's member has commented
  and that the viewing member may read, leaving out documents in trash, most
  recently recorded first as the device saw them, and shall say there are none
  rather than fail when it holds none.
- **FR-PROFILE-003** When a list has more entries than were loaded, the system
  shall offer a control that appends the next entries to that list.
- **FR-PROFILE-004** When the signed-in user activates their name in the
  sidebar footer, the system shall open their own profile.

### Account section

- **FR-PROFILE-010** When the profile is the member's own, the system shall
  show an account section with their username, their workspace groups, and
  controls to change the username and the password.
- **FR-PROFILE-011** When the profile belongs to another member, the system
  shall not show an account section.
- **FR-PROFILE-012** When the profile owner activates a **Change** control,
  the system shall reveal that change form in place and move focus to its
  first field.
- **FR-PROFILE-013** When the profile owner cancels a change form or presses
  Escape inside it, the system shall hide the form, discard what was typed,
  and return focus to the control that opened it.
- **FR-PROFILE-014** When the profile owner opens one change form while the
  other is open, the system shall hide the other form and discard what was
  typed in it.
- **FR-PROFILE-015** While the device is offline, the system shall disable the
  **Change** controls and state that changing account details needs a
  connection.

### Changing the username

- **FR-PROFILE-020** When the username form opens, the system shall fill the
  field with the current username.
- **FR-PROFILE-021** When the profile owner submits a username that is empty
  or contains a character other than a letter, number, hyphen, or underscore,
  the system shall keep the form open, show the reason beside the field, move
  focus to the field, and send no change.
- **FR-PROFILE-022** When the profile owner submits the username they already
  have, the system shall hide the form and send no change.
- **FR-PROFILE-023** When a username change succeeds, the system shall hide
  the form, show the new username in the profile, and confirm the change in
  the account section.

### Changing the password

- **FR-PROFILE-030** When the profile owner submits a new password shorter
  than eight characters, the system shall keep the form open, show the reason
  beside the new password field, move focus to it, and send no change.
- **FR-PROFILE-031** When the profile owner submits a confirmation that
  differs from the new password, the system shall keep the form open, show the
  reason beside the confirmation field, move focus to it, and send no change.
- **FR-PROFILE-032** The system shall mask both password fields until the
  profile owner asks to show them, and shall mask them again when asked to
  hide them.
- **FR-PROFILE-033** When a password change succeeds, the system shall hide
  the form, discard the typed password, and confirm the change in the account
  section.
- **FR-PROFILE-034** When a password change succeeds, the system shall let the
  profile owner sign in offline on this device with the new password.

### Saving and failure

- **FR-PROFILE-040** While a change is being saved, the system shall not
  accept a second submission of that form.
- **FR-PROFILE-041** When a change is rejected, the system shall keep the form
  open with what was typed and show the reason in the form.

### Settings

- **FR-PROFILE-050** The settings user tab shall offer a control that opens
  the signed-in user's own profile, and shall not offer its own username or
  password form.

### Names and pictures

- **FR-PROFILE-060** Wherever the app names a member (the sidebar footer, the
  settings user tab and member list, a profile, the share dialog, document
  activity, the mention picker, and presence), it shall show the member's
  first and last name when the account has either, and the username
  otherwise.
- **FR-PROFILE-061** Wherever the app shows a member's avatar (the sidebar
  footer, the settings user tab and member list, a profile, the mention
  picker, and presence), it shall show the account's picture when it has one,
  and otherwise the first letter of the shown name on the member's colour; a
  picture that fails to load, for example offline, shall fall back to the
  letter.
- **FR-PROFILE-062** A profile, a settings member row, and a mention picker
  entry that show a full name shall also show the username, and the own
  profile's account section shall still change the username, not the name.
- **FR-PROFILE-063** The app shall offer no way to edit a first name, last
  name, or picture; they come from single sign-on (`FR-OIDC-050`).

## Implementation notes

- `App.svelte` passes `UserProfile.svelte` an `account` object only when
  `isOwnProfile` (in `users.ts`) matches the routed profile id to the session's
  user id; its `onSaveUsername` and
  `onSavePassword` resolve to `null` on success or to the reason on failure.
- Both changes go through GraphQL `Mutation.updateUser`; the server remains the
  authority (`FR-MEMBER-001`, `FR-AUTH-006`, `FR-GRAPHQL-061`).
- `applyUserSummary` in `members.svelte.ts` propagates a rename to the session, the
  cached directory, the offline sign-in identity, and collaboration presence.
- `memberDisplayName` and `MemberAvatar.svelte` are the one rule for the shown
  name and the avatar (`FR-PROFILE-060`, `FR-PROFILE-061`). `UserProfile.svelte`
  takes the shown name and picture apart from `username`, which stays the
  account's username for `AccountSettings.svelte`.
  `SettingsPage.svelte` delegates the signed-in profile, appearance, and
  workspace summary to `settings/SettingsGeneralTab.svelte` (`FR-PROFILE-050`),
  offline storage controls to `settings/SettingsOfflineTab.svelte`, and
  administrator invitations and member/group management to
  `settings/SettingsInvitationsTab.svelte` and `settings/SettingsMembersTab.svelte`;
  `SidebarFooter.svelte` renders the sidebar footer identity and profile action
  (`FR-PROFILE-004`).
  `saveLocalAuth` stores the offline verifier for `FR-PROFILE-034`.
- Field naming and focus after an invalid submit follow the signed-out form
  rules in `FR-ASSISTIVE-009` and `FR-ASSISTIVE-010`.
- The tagged list (`FR-PROFILE-005`) reads the register of the members each
  document tags, which the device that changes a document keeps in line with
  its mentions (`FR-COLLAB-032`). The server lists from `document_mentions`
  (`FR-COLLAB-031`) and filters by what the viewer may read; offline, the
  device lists from its own store (`FR-SYNC-044`), keeping only documents
  whose summaries it holds for the signed-in member. Online the server is
  always asked; the device's store answers only when offline or when the
  server cannot be reached (DR-0061).
- The commented list (`FR-PROFILE-007`) mirrors the tagged list using the
  `map:commenters` register, which the device that changes a document keeps in
  line with authors of active comments (`FR-COLLAB-090`). The server lists
  from `document_comments` (`FR-COLLAB-089`) and filters by what the viewer
  may read; offline, the device lists from its IndexedDB `commenters` store
  (`FR-SYNC-046`), intersected with the viewer's cached readable document
  summaries (DR-0100).

## Out of scope

- Who may change which account: `FR-MEMBER-001` in
  [product.spec.md](../../../../../docs/specs/product.spec.md).
- Asking for the current password before a change. The server does not
  require it today.
- Administrator edits of other members, which stay in the settings members
  tab.
- The `#/u/<user-id>` route shape, owned by
  [router.spec.md](../../navigation/router.spec.md).

## Acceptance criteria

- `FR-PROFILE-001`–`FR-PROFILE-003`, `FR-PROFILE-010`, `FR-PROFILE-011`,
  `FR-PROFILE-023` — `UserProfile.test.ts` renders a profile with both lists,
  opens an entry, appends a further page of entries, and asserts the account
  section appears only on the own profile and follows a rename.
- `FR-PROFILE-005`, `FR-PROFILE-006` — `UserProfile.test.ts` lists the pages
  that tag the member with when, opens one, appends the next page, says none
  tag them, and retries after a failure;
  `a_profile_lists_the_documents_that_tag_a_member_and_the_caller_may_read`
  in `src/controller/tests.rs` lists only readable documents not in trash,
  newest first, a page at a time, also over GraphQL; the `FR-PROFILE-006`
  case of `workspaceSocket.test.ts` lists offline from the device's store,
  only documents whose summaries the device holds and not in trash, and asks
  the server while online; verified in the running app: a member mentioned on
  a page shows the page under **Tagged in** on their profile.
- `FR-PROFILE-007`, `FR-PROFILE-008` — `UserProfile.test.ts` lists the pages
  where the member has commented with when, opens one, appends the next page,
  says none have comments from them, and retries after a failure;
  `UserProfile.browser.test.ts` verifies two-column spacing with tall activity
  lists and the `:focus-visible` ring on profile entries;
  `a_profile_lists_the_documents_where_a_member_commented_and_the_caller_may_read`
  in `src/controller/tests/graphql_relations.rs` lists only readable documents
  not in trash, newest first, a page at a time, also over GraphQL; the
  `FR-PROFILE-008` cases of `workspaceSocket.test.ts` list offline from the
  device's `commenters` store, only documents whose summaries the device holds
  and not in trash, and ask the server while online; verified in the running
  app: posting a comment shows the page under **Commented on** on the author's
  profile, and deleting all of their comments removes it.
- `FR-PROFILE-010`, `FR-PROFILE-011` — `users.test.ts` asserts `isOwnProfile`
  is true only when the profile's member is the signed-in user.
- `FR-PROFILE-004` — `Sidebar.test.ts` activates the footer name and asserts
  the profile handler receives the session's user id.
- `FR-PROFILE-012`–`FR-PROFILE-015`, `FR-PROFILE-020`–`FR-PROFILE-023`,
  `FR-PROFILE-030`–`FR-PROFILE-033`, `FR-PROFILE-040`, `FR-PROFILE-041` —
  `AccountSettings.test.ts` drives each change form through open, cancel,
  Escape, invalid input, success, rejection, a pending save, and the offline
  state.
- `FR-PROFILE-050` — `SettingsPage.test.ts` asserts the user tab opens the own
  profile and renders no username or password field.
- `FR-PROFILE-034` — verified in the running app: after a password change the
  stored offline sign-in verifier accepts the new password.
- `FR-PROFILE-060`–`FR-PROFILE-063` — `users.test.ts` derives the shown name
  and initial and matches people by name or username; `MemberAvatar.test.ts`
  renders the picture and falls back to the letter when it fails to load;
  `UserProfile.test.ts`, `SettingsPage.test.ts`, and `Sidebar.test.ts` show
  the full name, the username beside it, and the picture;
  `ShareOptions.test.ts` shows names in the share dialog;
  `RichTextEditor.test.ts` shows names, usernames, and pictures in the
  mention picker and filters by name while still inserting `@username`;
  `CanvasBlock.test.ts` draws a picture beside a canvas pointer.
