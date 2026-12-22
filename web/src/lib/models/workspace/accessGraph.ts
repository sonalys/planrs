import {
  type FolderKey,
  groupSubject,
  INHERIT_SUBJECT,
  isGroupSubject,
  tryUserId,
  type UserId,
  WORKSPACE_FOLDER_KEY,
} from '@/lib/models/ids'
import type {
  GroupSummary,
  InheritedAccess,
  UserDirectoryEntry,
} from '@/lib/models/types'
import {
  ADMIN_GROUP,
  groupLabel,
  hasFullName,
  isDeletedUser,
  MEMBER_GROUP,
  memberDisplayName,
  sortGroups,
} from './users'

export type EffectiveAccessLevel = 'owner' | 'editor' | 'viewer' | 'none'

export type AccessPathStatus =
  | 'effective'
  | 'secondary'
  | 'overridden'
  | 'blocked'
  | 'restricted'

export interface AccessGraphAncestor {
  key: FolderKey
  label: string
}

export interface AccessGraphInput {
  target: {
    kind: 'document' | 'folder'
    id: string
    label: string
  }
  ancestors: readonly AccessGraphAncestor[]
  users: readonly UserDirectoryEntry[]
  groups: readonly GroupSummary[]
  relations: Readonly<Record<string, string>>
  ownerId: UserId | null
  currentUserId?: UserId | null
  inherited: readonly InheritedAccess[]
}

export interface AccessTracePath {
  subjectId: string
  scopeId: string
  scopeLabel: string
  scopeIsTarget: boolean
  grantedLevel: EffectiveAccessLevel
  relationLabel: string
  status: AccessPathStatus
  reason: string
}

export interface AccessGraphSubjectNode {
  id: string
  kind: 'user' | 'group' | 'public'
  label: string
  subtitle: string
  userId: UserId | null
  groupName: string | null
  memberNames: string[]
  representedNames: string[]
  effectiveLevel: EffectiveAccessLevel
  explicitlyBlocked: boolean
  isPendingOwner: boolean
  isInheritedOwner: boolean
  isCurrentUser: boolean
  isDeleted: boolean
  summary: string
  paths: AccessTracePath[]
}

export interface AccessGraphScopeNode {
  id: string
  label: string
  subtitle: string
  isTarget: boolean
  isolated: boolean
  folderKey: FolderKey | null
  subjectIds: string[]
  ruleCount: number
}

export interface AccessGraphEdge {
  id: string
  from: string
  to: string
  relationLabel: string
  status: AccessPathStatus
  level: EffectiveAccessLevel
  subjectId: string
  scopeId: string
}

export interface AccessGraphModel {
  isolated: boolean
  hasOwner: boolean
  subjects: AccessGraphSubjectNode[]
  scopes: AccessGraphScopeNode[]
  edges: AccessGraphEdge[]
  stats: {
    withAccess: number
    blocked: number
    noAccess: number
    publicAccess: boolean
  }
}

const LEVEL_RANK: Record<EffectiveAccessLevel, number> = {
  owner: 3,
  editor: 2,
  viewer: 1,
  none: 0,
}

const STATUS_PRIORITY: Record<AccessPathStatus, number> = {
  effective: 5,
  blocked: 4,
  secondary: 3,
  overridden: 2,
  restricted: 1,
}

const TARGET_SCOPE_ID = 'scope:target'

function groupTitle(name: string): string {
  if (name === ADMIN_GROUP) return 'Admins'
  if (name === MEMBER_GROUP) return 'Members'
  return groupLabel(name)
}

export function accessLevelLabel(
  level: EffectiveAccessLevel,
  targetKind: 'document' | 'folder',
): string {
  if (level === 'owner') return 'Owner'
  if (level === 'editor') {
    return targetKind === 'folder' ? 'Can create & edit' : 'Can edit'
  }
  if (level === 'viewer') return 'Can view'
  return 'Restricted'
}

function normalizeDirectLevel(
  value: string | undefined,
): EffectiveAccessLevel | null {
  if (value === 'owner' || value === 'editor' || value === 'viewer') {
    return value
  }
  if (value === 'none') return 'none'
  return null
}

function scopeFolderId(key: string): string {
  return `scope:folder:${key}`
}

function groupNodeId(group: string): string {
  return `group:${group}`
}

function formatNameList(names: readonly string[], limit = 5): string {
  if (names.length <= limit) return names.join(', ')
  return `${names.slice(0, limit).join(', ')} +${names.length - limit} more`
}

interface RawCandidatePath {
  groupName: string | null
  groupLabel: string | null
  scopeId: string
  scopeLabel: string
  scopeIsTarget: boolean
  folderKey: FolderKey | null
  grantedLevel: EffectiveAccessLevel
  isOwnerPath: boolean
  isPendingOwner: boolean
  isBuiltInAdmin: boolean
  isDefaultWorkspaceViewer: boolean
}

export function buildAccessGraph(input: AccessGraphInput): AccessGraphModel {
  const isolated = input.relations[INHERIT_SUBJECT] === 'none'
  const isWorkspaceRoot =
    input.target.kind === 'folder' && input.target.id === WORKSPACE_FOLDER_KEY
  const hasOwner = input.target.kind === 'document' || !isWorkspaceRoot
  const pendingPrivateOwner =
    isolated && hasOwner && input.ownerId === null
      ? (input.currentUserId ?? null)
      : null
  const directOwnerId = hasOwner ? (input.ownerId ?? pendingPrivateOwner) : null

  const activeInherited = isolated ? [] : input.inherited
  const inheritedBySubject = new Map<string, InheritedAccess[]>()
  for (const entry of activeInherited) {
    const existing = inheritedBySubject.get(entry.subject_id) ?? []
    existing.push(entry)
    inheritedBySubject.set(entry.subject_id, existing)
  }

  const hasExplicitMemberWorkspaceRule = (
    inheritedBySubject.get(groupSubject(MEMBER_GROUP)) ?? []
  ).some((entry) => entry.folder === WORKSPACE_FOLDER_KEY)

  const usersById = new Map<UserId, UserDirectoryEntry>()
  for (const user of input.users) {
    usersById.set(user.id, user)
  }

  const extraUserIds = new Set<UserId>()
  if (directOwnerId) extraUserIds.add(directOwnerId)
  for (const subject of Object.keys(input.relations)) {
    if (
      subject === '*' ||
      subject === INHERIT_SUBJECT ||
      isGroupSubject(subject)
    ) {
      continue
    }
    const parsed = tryUserId(subject)
    if (parsed) extraUserIds.add(parsed)
  }
  for (const entry of activeInherited) {
    if (
      entry.subject_id === '*' ||
      entry.subject_id === INHERIT_SUBJECT ||
      isGroupSubject(entry.subject_id)
    ) {
      continue
    }
    const parsed = tryUserId(entry.subject_id)
    if (parsed) extraUserIds.add(parsed)
  }

  const allUsers: UserDirectoryEntry[] = [...input.users]
  for (const extraId of extraUserIds) {
    if (!usersById.has(extraId)) {
      const placeholder: UserDirectoryEntry = {
        id: extraId,
        username: `user-${extraId.slice(0, 6)}`,
        groups: [],
      }
      usersById.set(extraId, placeholder)
      allUsers.push(placeholder)
    }
  }

  const groupAllMemberNames = new Map<string, Set<string>>()
  const activeUserGroupsById = new Map<UserId, string[]>()
  for (const user of allUsers) {
    if (isDeletedUser(user)) {
      activeUserGroupsById.set(user.id, [])
      continue
    }
    const groups =
      user.groups && user.groups.length > 0
        ? sortGroups(user.groups)
        : [MEMBER_GROUP]
    activeUserGroupsById.set(user.id, groups)
    const displayName = memberDisplayName(user) || user.username
    for (const group of groups) {
      const names = groupAllMemberNames.get(group) ?? new Set<string>()
      names.add(displayName)
      groupAllMemberNames.set(group, names)
    }
  }

  const inheritedOwnerEntry =
    !isolated && hasOwner
      ? (activeInherited
          .filter(
            (entry) =>
              entry.relation === 'owner' &&
              !isGroupSubject(entry.subject_id) &&
              entry.subject_id !== INHERIT_SUBJECT &&
              entry.subject_id !== '*',
          )
          .sort((left, right) => right.folder.length - left.folder.length)[0] ??
        null)
      : null
  const inheritedOwnerUserId = inheritedOwnerEntry
    ? tryUserId(inheritedOwnerEntry.subject_id)
    : null
  const effectiveInheritedOwnerId =
    directOwnerId === null &&
    inheritedOwnerUserId !== null &&
    !(inheritedOwnerUserId in input.relations)
      ? inheritedOwnerUserId
      : null

  interface GroupAccumulator {
    id: string
    name: string
    label: string
    representedNames: Set<string>
    effectiveLevel: EffectiveAccessLevel
    explicitlyBlocked: boolean
    paths: Map<string, AccessTracePath>
  }

  const groupMap = new Map<string, GroupAccumulator>()
  const edgeMap = new Map<string, AccessGraphEdge>()
  const scopeSubjects = new Map<string, Set<string>>()
  const activeScopeIds = new Set<string>([TARGET_SCOPE_ID])
  const subjects: AccessGraphSubjectNode[] = []

  const targetLabel = input.target.label
  const targetKind = input.target.kind
  let withAccess = 0
  let blocked = 0
  let noAccess = 0

  function ensureGroup(name: string): GroupAccumulator {
    const id = groupNodeId(name)
    let acc = groupMap.get(id)
    if (!acc) {
      acc = {
        id,
        name,
        label: groupTitle(name),
        representedNames: new Set<string>(),
        effectiveLevel: 'none',
        explicitlyBlocked: false,
        paths: new Map<string, AccessTracePath>(),
      }
      groupMap.set(id, acc)
    }
    return acc
  }

  function recordEdge(params: {
    subjectId: string
    scopeId: string
    relationLabel: string
    status: AccessPathStatus
    level: EffectiveAccessLevel
  }): void {
    activeScopeIds.add(params.scopeId)
    const sSet = scopeSubjects.get(params.scopeId) ?? new Set<string>()
    sSet.add(params.subjectId)
    scopeSubjects.set(params.scopeId, sSet)

    const key = `${params.subjectId}|${params.scopeId}`
    const existing = edgeMap.get(key)
    if (!existing) {
      edgeMap.set(key, {
        id: `rel:${key}`,
        from: params.subjectId,
        to: params.scopeId,
        relationLabel: params.relationLabel,
        status: params.status,
        level: params.level,
        subjectId: params.subjectId,
        scopeId: params.scopeId,
      })
      return
    }
    if (
      STATUS_PRIORITY[params.status] > STATUS_PRIORITY[existing.status] ||
      (params.status === existing.status &&
        LEVEL_RANK[params.level] > LEVEL_RANK[existing.level])
    ) {
      existing.status = params.status
      existing.level = params.level
      existing.relationLabel = params.relationLabel
    }
  }

  for (const user of allUsers) {
    const deleted = isDeletedUser(user)
    const isDirectOwner = directOwnerId === user.id
    const isInheritedOwner = effectiveInheritedOwnerId === user.id
    const isPending = pendingPrivateOwner === user.id && input.ownerId === null
    const directUserLevel = normalizeDirectLevel(input.relations[user.id])
    const inheritedUserEntries = inheritedBySubject.get(user.id) ?? []

    if (
      deleted &&
      !isDirectOwner &&
      !isInheritedOwner &&
      directUserLevel === null &&
      inheritedUserEntries.length === 0
    ) {
      continue
    }

    const userGroups = activeUserGroupsById.get(user.id) ?? []
    const isMemberUser = !deleted && userGroups.includes(MEMBER_GROUP)
    const displayName = memberDisplayName(user) || user.username

    if (isDirectOwner) {
      if (!deleted) withAccess += 1
      const subjectId = `user:${user.id}`
      const relationLabel = isPending ? 'Owner (on save)' : 'Owner'
      const reason = isPending
        ? `Becomes owner of “${targetLabel}” when saved as private`
        : `Direct owner of “${targetLabel}”`
      const subtitleParts: string[] = [isPending ? 'On save' : 'Direct']
      if (user.id === input.currentUserId) subtitleParts.push('you')
      if (deleted) subtitleParts.push('removed')
      const path: AccessTracePath = {
        subjectId,
        scopeId: TARGET_SCOPE_ID,
        scopeLabel: targetLabel,
        scopeIsTarget: true,
        grantedLevel: 'owner',
        relationLabel,
        status: 'effective',
        reason,
      }
      subjects.push({
        id: subjectId,
        kind: 'user',
        label: displayName,
        subtitle: subtitleParts.join(' · '),
        userId: user.id,
        groupName: null,
        memberNames: [],
        representedNames: [],
        effectiveLevel: 'owner',
        explicitlyBlocked: false,
        isPendingOwner: isPending,
        isInheritedOwner: false,
        isCurrentUser: user.id === input.currentUserId,
        isDeleted: deleted,
        summary: `${reason}.`,
        paths: [path],
      })
      recordEdge({
        subjectId,
        scopeId: TARGET_SCOPE_ID,
        relationLabel,
        status: 'effective',
        level: 'owner',
      })
      continue
    }

    if (isInheritedOwner && inheritedOwnerEntry) {
      if (!deleted) withAccess += 1
      const subjectId = `user:${user.id}`
      const folderScopeId = scopeFolderId(inheritedOwnerEntry.folder)
      const folderLabel = inheritedOwnerEntry.folderLabel ?? 'Parent folder'
      const reason = `Inherited owner from “${folderLabel}”`
      const subtitleParts: string[] = ['Inherited']
      if (user.id === input.currentUserId) subtitleParts.push('you')
      if (deleted) subtitleParts.push('removed')
      const path: AccessTracePath = {
        subjectId,
        scopeId: folderScopeId,
        scopeLabel: folderLabel,
        scopeIsTarget: false,
        grantedLevel: 'owner',
        relationLabel: 'Owner',
        status: 'effective',
        reason,
      }
      subjects.push({
        id: subjectId,
        kind: 'user',
        label: displayName,
        subtitle: subtitleParts.join(' · '),
        userId: user.id,
        groupName: null,
        memberNames: [],
        representedNames: [],
        effectiveLevel: 'owner',
        explicitlyBlocked: false,
        isPendingOwner: false,
        isInheritedOwner: true,
        isCurrentUser: user.id === input.currentUserId,
        isDeleted: deleted,
        summary: `${reason}.`,
        paths: [path],
      })
      recordEdge({
        subjectId,
        scopeId: folderScopeId,
        relationLabel: 'Owner',
        status: 'effective',
        level: 'owner',
      })
      continue
    }

    const candidates: RawCandidatePath[] = []
    let hasGranularInheritedUserRule = false

    if (directUserLevel !== null) {
      candidates.push({
        groupName: null,
        groupLabel: null,
        scopeId: TARGET_SCOPE_ID,
        scopeLabel: targetLabel,
        scopeIsTarget: true,
        folderKey: null,
        grantedLevel: directUserLevel,
        isOwnerPath: false,
        isPendingOwner: false,
        isBuiltInAdmin: false,
        isDefaultWorkspaceViewer: false,
      })
    }

    for (const entry of inheritedUserEntries) {
      const level = normalizeDirectLevel(entry.relation)
      if (!level || level === 'none') continue
      if (
        level === 'owner' &&
        inheritedOwnerEntry !== null &&
        entry.folder === inheritedOwnerEntry.folder &&
        directOwnerId !== null &&
        directUserLevel === null
      ) {
        continue
      }
      const isDefaultWsViewer =
        isMemberUser &&
        entry.folder === WORKSPACE_FOLDER_KEY &&
        level === 'viewer'
      if (isDefaultWsViewer) {
        if (!hasExplicitMemberWorkspaceRule) {
          candidates.push({
            groupName: MEMBER_GROUP,
            groupLabel: groupTitle(MEMBER_GROUP),
            scopeId: scopeFolderId(entry.folder),
            scopeLabel: entry.folderLabel ?? 'Workspace',
            scopeIsTarget: false,
            folderKey: entry.folder,
            grantedLevel: level,
            isOwnerPath: false,
            isPendingOwner: false,
            isBuiltInAdmin: false,
            isDefaultWorkspaceViewer: true,
          })
        }
        continue
      }
      hasGranularInheritedUserRule = true
      candidates.push({
        groupName: null,
        groupLabel: null,
        scopeId: scopeFolderId(entry.folder),
        scopeLabel: entry.folderLabel ?? 'Parent folder',
        scopeIsTarget: false,
        folderKey: entry.folder,
        grantedLevel: level,
        isOwnerPath: level === 'owner',
        isPendingOwner: false,
        isBuiltInAdmin: false,
        isDefaultWorkspaceViewer: false,
      })
    }

    for (const group of userGroups) {
      const subject = groupSubject(group)
      const directGroupLevel = normalizeDirectLevel(input.relations[subject])
      if (directGroupLevel !== null) {
        candidates.push({
          groupName: group,
          groupLabel: groupTitle(group),
          scopeId: TARGET_SCOPE_ID,
          scopeLabel: targetLabel,
          scopeIsTarget: true,
          folderKey: null,
          grantedLevel: directGroupLevel,
          isOwnerPath: false,
          isPendingOwner: false,
          isBuiltInAdmin: false,
          isDefaultWorkspaceViewer: false,
        })
      } else if (isWorkspaceRoot && group === ADMIN_GROUP) {
        candidates.push({
          groupName: group,
          groupLabel: groupTitle(group),
          scopeId: TARGET_SCOPE_ID,
          scopeLabel: targetLabel,
          scopeIsTarget: true,
          folderKey: null,
          grantedLevel: 'editor',
          isOwnerPath: false,
          isPendingOwner: false,
          isBuiltInAdmin: true,
          isDefaultWorkspaceViewer: false,
        })
      }

      const inheritedGroupEntries = inheritedBySubject.get(subject) ?? []
      for (const entry of inheritedGroupEntries) {
        const level = normalizeDirectLevel(entry.relation)
        if (!level || level === 'none') continue
        candidates.push({
          groupName: group,
          groupLabel: groupTitle(group),
          scopeId: scopeFolderId(entry.folder),
          scopeLabel: entry.folderLabel ?? 'Parent folder',
          scopeIsTarget: false,
          folderKey: entry.folder,
          grantedLevel: level,
          isOwnerPath: level === 'owner',
          isPendingOwner: false,
          isBuiltInAdmin: false,
          isDefaultWorkspaceViewer: false,
        })
      }
    }

    const userBlocked = directUserLevel === 'none'
    const hasUserDirectOverride =
      directUserLevel === 'editor' || directUserLevel === 'viewer'

    const directGroupRuleByGroup = new Map<string, EffectiveAccessLevel>()
    for (const group of userGroups) {
      const level = normalizeDirectLevel(input.relations[groupSubject(group)])
      if (level !== null) directGroupRuleByGroup.set(group, level)
    }

    const activeCandidates: RawCandidatePath[] = []
    const preliminaries: Array<{
      candidate: RawCandidatePath
      active: boolean
      status?: AccessPathStatus
    }> = []

    for (const candidate of candidates) {
      if (userBlocked) {
        if (
          candidate.scopeIsTarget &&
          candidate.groupName === null &&
          candidate.grantedLevel === 'none'
        ) {
          preliminaries.push({ candidate, active: false, status: 'blocked' })
        }
        continue
      }

      if (!candidate.scopeIsTarget) {
        if (hasUserDirectOverride) continue
        if (
          candidate.groupName !== null &&
          directGroupRuleByGroup.has(candidate.groupName)
        ) {
          continue
        }
        activeCandidates.push(candidate)
        preliminaries.push({ candidate, active: true })
        continue
      }

      if (candidate.grantedLevel === 'none') {
        if (!hasUserDirectOverride) {
          preliminaries.push({ candidate, active: false, status: 'blocked' })
        }
        continue
      }

      activeCandidates.push(candidate)
      preliminaries.push({ candidate, active: true })
    }

    let effectiveLevel: EffectiveAccessLevel = 'none'
    for (const active of activeCandidates) {
      if (LEVEL_RANK[active.grantedLevel] > LEVEL_RANK[effectiveLevel]) {
        effectiveLevel = active.grantedLevel
      }
    }

    const hasDirectTargetEffective = activeCandidates.some(
      (candidate) =>
        candidate.scopeIsTarget &&
        candidate.groupName === null &&
        candidate.grantedLevel === effectiveLevel,
    )

    const hasOtherActiveAtOrAbove = (skip: RawCandidatePath): boolean =>
      activeCandidates.some(
        (other) =>
          other !== skip &&
          LEVEL_RANK[other.grantedLevel] >= LEVEL_RANK[skip.grantedLevel],
      )

    const effectivePaths: Array<{
      groupName: string | null
      path: AccessTracePath
    }> = []

    for (const item of preliminaries) {
      const { candidate } = item
      let status: AccessPathStatus
      if (item.active) {
        if (
          hasDirectTargetEffective &&
          candidate.groupName !== null &&
          candidate.grantedLevel === effectiveLevel
        ) {
          continue
        }
        if (candidate.grantedLevel !== effectiveLevel) continue
        status = 'effective'
      } else {
        status = item.status ?? 'overridden'
        if (status !== 'blocked') continue
      }
      if (
        candidate.isDefaultWorkspaceViewer &&
        (directGroupRuleByGroup.has(MEMBER_GROUP) ||
          hasOtherActiveAtOrAbove(candidate))
      ) {
        continue
      }
      const levelText = accessLevelLabel(
        candidate.grantedLevel,
        targetKind,
      ).toLowerCase()
      const relationLabel = accessLevelLabel(candidate.grantedLevel, targetKind)
      let reason: string
      if (candidate.isBuiltInAdmin) {
        reason = `Workspace admin via ${candidate.groupLabel}`
      } else if (status === 'blocked') {
        reason =
          candidate.groupLabel !== null
            ? `Blocked via ${candidate.groupLabel} on “${candidate.scopeLabel}”`
            : `Explicitly blocked on “${candidate.scopeLabel}”`
      } else if (candidate.scopeIsTarget) {
        reason =
          candidate.groupLabel !== null
            ? `Direct ${levelText} via ${candidate.groupLabel} on “${candidate.scopeLabel}”`
            : `Direct ${levelText} on “${candidate.scopeLabel}”`
      } else {
        reason =
          candidate.groupLabel !== null
            ? `Inherited ${levelText} via ${candidate.groupLabel} from “${candidate.scopeLabel}”`
            : `Inherited ${levelText} from “${candidate.scopeLabel}”`
      }
      effectivePaths.push({
        groupName: candidate.groupName,
        path: {
          subjectId: candidate.groupName
            ? groupNodeId(candidate.groupName)
            : `user:${user.id}`,
          scopeId: candidate.scopeId,
          scopeLabel: candidate.scopeLabel,
          scopeIsTarget: candidate.scopeIsTarget,
          grantedLevel: candidate.grantedLevel,
          relationLabel,
          status,
          reason,
        },
      })
    }

    const explicitlyBlocked =
      effectiveLevel === 'none' &&
      effectivePaths.some((entry) => entry.path.status === 'blocked')

    if (!deleted) {
      if (effectiveLevel !== 'none') withAccess += 1
      else if (explicitlyBlocked) blocked += 1
      else noAccess += 1
    }

    const hasGranularPermission =
      directUserLevel !== null ||
      hasGranularInheritedUserRule ||
      deleted ||
      userGroups.length === 0

    if (!hasGranularPermission) {
      const groupEntries = effectivePaths.filter(
        (entry): entry is { groupName: string; path: AccessTracePath } =>
          entry.groupName !== null,
      )
      if (groupEntries.length > 0) {
        for (const entry of groupEntries) {
          const groupAcc = ensureGroup(entry.groupName)
          groupAcc.representedNames.add(displayName)
          if (
            entry.path.status === 'effective' &&
            LEVEL_RANK[entry.path.grantedLevel] >
              LEVEL_RANK[groupAcc.effectiveLevel]
          ) {
            groupAcc.effectiveLevel = entry.path.grantedLevel
          }
          if (entry.path.status === 'blocked') {
            groupAcc.explicitlyBlocked = true
          }
          groupAcc.paths.set(entry.path.scopeId, entry.path)
          recordEdge({
            subjectId: groupAcc.id,
            scopeId: entry.path.scopeId,
            relationLabel: entry.path.relationLabel,
            status: entry.path.status,
            level: entry.path.grantedLevel,
          })
        }
      } else {
        const fallbackGroup = userGroups.includes(MEMBER_GROUP)
          ? MEMBER_GROUP
          : userGroups[0]
        const groupAcc = ensureGroup(fallbackGroup)
        groupAcc.representedNames.add(displayName)
        if (!groupAcc.paths.has(TARGET_SCOPE_ID)) {
          groupAcc.paths.set(TARGET_SCOPE_ID, {
            subjectId: groupAcc.id,
            scopeId: TARGET_SCOPE_ID,
            scopeLabel: targetLabel,
            scopeIsTarget: true,
            grantedLevel: 'none',
            relationLabel: 'Restricted',
            status: 'restricted',
            reason: `Restricted on “${targetLabel}”`,
          })
        }
        recordEdge({
          subjectId: groupAcc.id,
          scopeId: TARGET_SCOPE_ID,
          relationLabel: 'Restricted',
          status: 'restricted',
          level: 'none',
        })
      }
      continue
    }

    const directPaths = effectivePaths
      .filter((entry) => entry.groupName === null)
      .map((entry) => entry.path)

    if (directPaths.length === 0) {
      const fallbackGroup = userGroups.includes(MEMBER_GROUP)
        ? MEMBER_GROUP
        : userGroups[0]
      if (fallbackGroup) {
        const groupAcc = ensureGroup(fallbackGroup)
        groupAcc.representedNames.add(displayName)
        for (const entry of effectivePaths) {
          if (entry.groupName === fallbackGroup) {
            groupAcc.paths.set(entry.path.scopeId, entry.path)
            recordEdge({
              subjectId: groupAcc.id,
              scopeId: entry.path.scopeId,
              relationLabel: entry.path.relationLabel,
              status: entry.path.status,
              level: entry.path.grantedLevel,
            })
          }
        }
        continue
      }
      directPaths.push({
        subjectId: `user:${user.id}`,
        scopeId: TARGET_SCOPE_ID,
        scopeLabel: targetLabel,
        scopeIsTarget: true,
        grantedLevel: 'none',
        relationLabel: 'Restricted',
        status: 'restricted',
        reason: `Restricted on “${targetLabel}”`,
      })
    }

    const subtitleParts: string[] = []
    if (hasFullName(user)) subtitleParts.push(`@${user.username.trim()}`)
    if (user.id === input.currentUserId) subtitleParts.push('you')
    if (deleted) subtitleParts.push('removed')

    const subjectId = `user:${user.id}`
    subjects.push({
      id: subjectId,
      kind: 'user',
      label: displayName,
      subtitle: subtitleParts.join(' · '),
      userId: user.id,
      groupName: null,
      memberNames: [],
      representedNames: [],
      effectiveLevel,
      explicitlyBlocked,
      isPendingOwner: false,
      isInheritedOwner: false,
      isCurrentUser: user.id === input.currentUserId,
      isDeleted: deleted,
      summary: `${directPaths[0]?.reason ?? `Restricted on “${targetLabel}”`}.`,
      paths: directPaths,
    })

    for (const path of directPaths) {
      recordEdge({
        subjectId,
        scopeId: path.scopeId,
        relationLabel: path.relationLabel,
        status: path.status,
        level: path.grantedLevel,
      })
    }
  }

  for (const [subject, relation] of Object.entries(input.relations)) {
    if (!isGroupSubject(subject)) continue
    const level = normalizeDirectLevel(relation)
    if (level === null) continue
    const groupName = subject.slice('group:'.length)
    const gid = groupNodeId(groupName)
    if (groupMap.has(gid)) continue
    const groupAcc = ensureGroup(groupName)
    const status: AccessPathStatus = level === 'none' ? 'blocked' : 'effective'
    if (status === 'effective') groupAcc.effectiveLevel = level
    else groupAcc.explicitlyBlocked = true
    const label = accessLevelLabel(level, targetKind)
    const reason =
      status === 'blocked'
        ? `Blocked via ${groupAcc.label} on “${targetLabel}”`
        : `Direct ${label.toLowerCase()} via ${groupAcc.label} on “${targetLabel}”`
    groupAcc.paths.set(TARGET_SCOPE_ID, {
      subjectId: gid,
      scopeId: TARGET_SCOPE_ID,
      scopeLabel: targetLabel,
      scopeIsTarget: true,
      grantedLevel: level,
      relationLabel: label,
      status,
      reason,
    })
    recordEdge({
      subjectId: gid,
      scopeId: TARGET_SCOPE_ID,
      relationLabel: label,
      status,
      level,
    })
  }

  if (
    hasOwner &&
    directOwnerId === null &&
    effectiveInheritedOwnerId === null &&
    !isolated
  ) {
    const workspaceScopeId = scopeFolderId(WORKSPACE_FOLDER_KEY)
    const scopeId = activeScopeIds.has(workspaceScopeId)
      ? workspaceScopeId
      : TARGET_SCOPE_ID
    const scopeLabel = scopeId === workspaceScopeId ? 'Workspace' : targetLabel
    const adminNames = [...(groupAllMemberNames.get(ADMIN_GROUP) ?? [])].sort(
      (left, right) => left.localeCompare(right),
    )
    const ownerSubjectId = 'group:workspace-admins'
    const reason = 'Inherited from Workspace (managed by Workspace admins)'
    subjects.push({
      id: ownerSubjectId,
      kind: 'group',
      label: 'Workspace admins',
      subtitle: 'Inherited owner',
      userId: null,
      groupName: ADMIN_GROUP,
      memberNames: adminNames,
      representedNames: adminNames,
      effectiveLevel: 'owner',
      explicitlyBlocked: false,
      isPendingOwner: false,
      isInheritedOwner: true,
      isCurrentUser: false,
      isDeleted: false,
      summary: `${reason}.`,
      paths: [
        {
          subjectId: ownerSubjectId,
          scopeId,
          scopeLabel,
          scopeIsTarget: scopeId === TARGET_SCOPE_ID,
          grantedLevel: 'owner',
          relationLabel: 'Owner',
          status: 'effective',
          reason,
        },
      ],
    })
    recordEdge({
      subjectId: ownerSubjectId,
      scopeId,
      relationLabel: 'Owner',
      status: 'effective',
      level: 'owner',
    })
  }

  const orderedGroupNames = sortGroups(
    [...groupMap.values()].map((entry) => entry.name),
  )
  const groupRankMap = new Map(
    orderedGroupNames.map((name, idx) => [name, idx]),
  )

  for (const entry of [...groupMap.values()].sort(
    (left, right) =>
      (groupRankMap.get(left.name) ?? 0) - (groupRankMap.get(right.name) ?? 0),
  )) {
    const memberNames = [...(groupAllMemberNames.get(entry.name) ?? [])].sort(
      (left, right) => left.localeCompare(right),
    )
    const representedNames = [...entry.representedNames].sort((left, right) =>
      left.localeCompare(right),
    )
    const hasEffectiveAccess = entry.effectiveLevel !== 'none'
    const count =
      !hasEffectiveAccess && representedNames.length > 0
        ? representedNames.length
        : memberNames.length
    const countText = `${count} ${count === 1 ? 'member' : 'members'}`
    const subtitle = hasEffectiveAccess
      ? `${accessLevelLabel(entry.effectiveLevel, targetKind)} · ${countText}`
      : `${countText} · Restricted`

    let summary: string
    if (representedNames.length > 0) {
      const list = formatNameList(representedNames)
      if (hasEffectiveAccess) {
        const levelText = accessLevelLabel(
          entry.effectiveLevel,
          targetKind,
        ).toLowerCase()
        summary = `Represents ${list} (${levelText}).`
      } else if (entry.explicitlyBlocked) {
        summary = `Blocked on “${targetLabel}”. Represents ${list}.`
      } else {
        summary = `Restricted on “${targetLabel}”. Represents ${list}.`
      }
    } else if (memberNames.length > 0) {
      summary = `${countText} (${formatNameList(memberNames)}).`
    } else {
      const firstPath = [...entry.paths.values()][0]
      summary = `${firstPath?.reason ?? `Group rule for ${entry.label}`}.`
    }

    subjects.push({
      id: entry.id,
      kind: 'group',
      label: entry.label,
      subtitle,
      userId: null,
      groupName: entry.name,
      memberNames,
      representedNames,
      effectiveLevel: entry.effectiveLevel,
      explicitlyBlocked: entry.explicitlyBlocked && !hasEffectiveAccess,
      isPendingOwner: false,
      isInheritedOwner: false,
      isCurrentUser: false,
      isDeleted: false,
      summary,
      paths: [...entry.paths.values()],
    })
  }

  const directPublic = normalizeDirectLevel(input.relations['*'])
  const inheritedPublicEntries = inheritedBySubject.get('*') ?? []
  const publicTraces: AccessTracePath[] = []
  let effectivePublic: EffectiveAccessLevel = 'none'

  if (directPublic === 'viewer' || directPublic === 'editor') {
    effectivePublic = 'viewer'
    publicTraces.push({
      subjectId: 'public:*',
      scopeId: TARGET_SCOPE_ID,
      scopeLabel: targetLabel,
      scopeIsTarget: true,
      grantedLevel: 'viewer',
      relationLabel: 'Can view',
      status: 'effective',
      reason: `Public link enabled on “${targetLabel}”`,
    })
  } else if (directPublic === 'none') {
    publicTraces.push({
      subjectId: 'public:*',
      scopeId: TARGET_SCOPE_ID,
      scopeLabel: targetLabel,
      scopeIsTarget: true,
      grantedLevel: 'none',
      relationLabel: 'Restricted',
      status: 'blocked',
      reason: `Public link restricted on “${targetLabel}”`,
    })
  } else {
    for (const entry of inheritedPublicEntries) {
      effectivePublic = 'viewer'
      publicTraces.push({
        subjectId: 'public:*',
        scopeId: scopeFolderId(entry.folder),
        scopeLabel: entry.folderLabel ?? 'Parent folder',
        scopeIsTarget: false,
        grantedLevel: 'viewer',
        relationLabel: 'Can view',
        status: 'effective',
        reason: `Inherited public link from “${entry.folderLabel ?? 'Parent folder'}”`,
      })
    }
  }

  if (publicTraces.length === 0) {
    publicTraces.push({
      subjectId: 'public:*',
      scopeId: TARGET_SCOPE_ID,
      scopeLabel: targetLabel,
      scopeIsTarget: true,
      grantedLevel: 'none',
      relationLabel: 'Restricted',
      status: 'restricted',
      reason: `Public link is restricted on “${targetLabel}”`,
    })
  }

  const publicExplicitlyBlocked =
    effectivePublic === 'none' &&
    publicTraces.some((trace) => trace.status === 'blocked')

  subjects.push({
    id: 'public:*',
    kind: 'public',
    label: 'Anyone with link',
    subtitle: effectivePublic === 'viewer' ? 'Public read-only' : 'Restricted',
    userId: null,
    groupName: null,
    memberNames: [],
    representedNames: [],
    effectiveLevel: effectivePublic,
    explicitlyBlocked: publicExplicitlyBlocked,
    isPendingOwner: false,
    isInheritedOwner: false,
    isCurrentUser: false,
    isDeleted: false,
    summary: `${publicTraces[0]?.reason ?? `Public link is restricted on “${targetLabel}”`}.`,
    paths: publicTraces,
  })

  for (const path of publicTraces) {
    recordEdge({
      subjectId: 'public:*',
      scopeId: path.scopeId,
      relationLabel: path.relationLabel,
      status: path.status,
      level: path.grantedLevel,
    })
  }

  subjects.sort((left, right) => {
    const rankDiff =
      LEVEL_RANK[right.effectiveLevel] - LEVEL_RANK[left.effectiveLevel]
    if (rankDiff !== 0) return rankDiff
    if (left.explicitlyBlocked !== right.explicitlyBlocked) {
      return left.explicitlyBlocked ? -1 : 1
    }
    const kindOrder = { user: 0, group: 1, public: 2 } as const
    if (left.kind !== right.kind) {
      return kindOrder[left.kind] - kindOrder[right.kind]
    }
    if (left.isCurrentUser !== right.isCurrentUser) {
      return left.isCurrentUser ? -1 : 1
    }
    return left.label.localeCompare(right.label)
  })

  const scopeRuleCounts = new Map<string, number>()
  for (const [subject, relation] of Object.entries(input.relations)) {
    if (subject === INHERIT_SUBJECT) continue
    if (relation === 'viewer' || relation === 'editor' || relation === 'none') {
      scopeRuleCounts.set(
        TARGET_SCOPE_ID,
        (scopeRuleCounts.get(TARGET_SCOPE_ID) ?? 0) + 1,
      )
    }
  }
  if (directOwnerId) {
    scopeRuleCounts.set(
      TARGET_SCOPE_ID,
      (scopeRuleCounts.get(TARGET_SCOPE_ID) ?? 0) + 1,
    )
  }

  let countedDefaultWsViewer = false
  for (const entry of activeInherited) {
    const sid = scopeFolderId(entry.folder)
    if (
      entry.folder === WORKSPACE_FOLDER_KEY &&
      entry.relation === 'viewer' &&
      !isGroupSubject(entry.subject_id) &&
      entry.subject_id !== '*'
    ) {
      const parsed = tryUserId(entry.subject_id)
      const userGroups = parsed ? (activeUserGroupsById.get(parsed) ?? []) : []
      if (userGroups.includes(MEMBER_GROUP)) {
        if (!hasExplicitMemberWorkspaceRule && !countedDefaultWsViewer) {
          countedDefaultWsViewer = true
          scopeRuleCounts.set(sid, (scopeRuleCounts.get(sid) ?? 0) + 1)
        }
        continue
      }
    }
    scopeRuleCounts.set(sid, (scopeRuleCounts.get(sid) ?? 0) + 1)
  }

  const scopeLabelsByKey = new Map<FolderKey, string>()
  for (const ancestor of input.ancestors) {
    scopeLabelsByKey.set(ancestor.key, ancestor.label)
  }
  for (const entry of activeInherited) {
    if (!scopeLabelsByKey.has(entry.folder)) {
      scopeLabelsByKey.set(entry.folder, entry.folderLabel ?? 'Parent folder')
    }
  }

  const ancestorKeysOrdered: FolderKey[] = []
  const seenKeys = new Set<FolderKey>()
  if (!isolated) {
    for (const ancestor of input.ancestors) {
      if (seenKeys.has(ancestor.key)) continue
      seenKeys.add(ancestor.key)
      const sid = scopeFolderId(ancestor.key)
      if (activeScopeIds.has(sid)) {
        ancestorKeysOrdered.push(ancestor.key)
      }
    }
    for (const entry of activeInherited) {
      if (seenKeys.has(entry.folder)) continue
      seenKeys.add(entry.folder)
      const sid = scopeFolderId(entry.folder)
      if (activeScopeIds.has(sid)) {
        ancestorKeysOrdered.push(entry.folder)
      }
    }
  }

  const scopes: AccessGraphScopeNode[] = ancestorKeysOrdered.map((key) => {
    const sid = scopeFolderId(key)
    const count = scopeRuleCounts.get(sid) ?? 0
    return {
      id: sid,
      label: scopeLabelsByKey.get(key) ?? 'Parent folder',
      subtitle:
        count > 0
          ? `${count} inherited ${count === 1 ? 'rule' : 'rules'}`
          : 'Ancestor folder',
      isTarget: false,
      isolated: false,
      folderKey: key,
      subjectIds: [...(scopeSubjects.get(sid) ?? [])],
      ruleCount: count,
    }
  })

  const targetCount = scopeRuleCounts.get(TARGET_SCOPE_ID) ?? 0
  scopes.push({
    id: TARGET_SCOPE_ID,
    label: targetLabel,
    subtitle: isolated
      ? `Private · ${targetCount} direct ${targetCount === 1 ? 'rule' : 'rules'}`
      : `${targetCount} direct ${targetCount === 1 ? 'rule' : 'rules'}`,
    isTarget: true,
    isolated,
    folderKey: null,
    subjectIds: [...(scopeSubjects.get(TARGET_SCOPE_ID) ?? [])],
    ruleCount: targetCount,
  })

  return {
    isolated,
    hasOwner,
    subjects,
    scopes,
    edges: [...edgeMap.values()],
    stats: {
      withAccess,
      blocked,
      noAccess,
      publicAccess: effectivePublic === 'viewer',
    },
  }
}
