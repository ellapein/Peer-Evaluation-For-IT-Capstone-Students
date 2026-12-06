import {
  collection,
  doc,
  getDoc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { deadlineFieldForTerm, formatDeadlineLabel } from '../lib/deadline';
import { MAX_NAME, MAX_PROJECT } from '../lib/peer';
import { recordAuditLogSafe } from './auditLogService';

const toDate = (v) => (v instanceof Timestamp ? v.toDate() : null);

const toTimestampOrNull = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : Timestamp.fromDate(d);
};

const toTeam = (id, d) => ({
  code: id,
  name: String(d.name ?? ''),
  project: String(d.project ?? ''),
  adviserId: String(d.adviserId ?? ''),
  createdAt: toDate(d.createdAt),
  midtermDeadline: toDate(d.midtermDeadline),
  finalDeadline: toDate(d.finalDeadline),
});

/** READ one team by its code (the code is the document id). */
export async function getTeam(code) {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  const path = `teams/${normalized}`;
  try {
    const snap = await getDoc(doc(db, 'teams', normalized));
    return snap.exists() ? toTeam(snap.id, snap.data()) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

/** REAL-TIME subscription to one team document. */
export function subscribeTeam(code, onData, onError) {
  const normalized = code.trim().toUpperCase();
  const path = `teams/${normalized}`;
  return onSnapshot(
    doc(db, 'teams', normalized),
    (snap) => {
      onData(snap.exists() ? toTeam(snap.id, snap.data()) : null);
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.GET, path);
      } catch (wrapped) {
        onError(wrapped);
      }
    },
  );
}

/** READ the teams owned by an adviser. */
export async function listAdviserTeams(adviserId, options) {
  const path = 'teams';
  const q = query(collection(db, 'teams'), where('adviserId', '==', adviserId));
  try {
    const snap = options?.fromServer
      ? await getDocsFromServer(q).catch((err) => {
          if (err?.code === 'unavailable') return getDocs(q);
          throw err;
        })
      : await getDocs(q);
    return snap.docs.map((d) => toTeam(d.id, d.data())).sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/** REAL-TIME subscription to the teams owned by an adviser. */
export function subscribeAdviserTeams(adviserId, onData, onError) {
  const path = 'teams';
  return onSnapshot(
    query(collection(db, 'teams'), where('adviserId', '==', adviserId)),
    (snap) => {
      const list = snap.docs.map((d) => toTeam(d.id, d.data())).sort((a, b) => a.name.localeCompare(b.name));
      onData(list);
    },
    (err) => {
      try {
        handleFirestoreError(err, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped);
      }
    },
  );
}

/** CREATE a team. The code becomes the document id, so it is unique by design. */
export async function createTeam(adviserId, v, actorName) {
  const code = v.code.trim().toUpperCase();
  const path = `teams/${code}`;
  if (await getTeam(code)) throw new Error('That team code is already used.');
  const cleanName = v.name.trim().slice(0, MAX_NAME);
  try {
    await setDoc(doc(db, 'teams', code), {
      name: cleanName,
      project: v.project.trim().slice(0, MAX_PROJECT),
      code,
      adviserId,
      midtermDeadline: toTimestampOrNull(v.midtermDeadline),
      finalDeadline: toTimestampOrNull(v.finalDeadline),
      createdAt: serverTimestamp(),
    });
    await recordAuditLogSafe({
      action: 'team_created',
      category: 'team',
      actorId: adviserId,
      actorName: actorName || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId,
      teamId: code,
      term: null,
      targetId: code,
      targetLabel: cleanName,
      details: `Created capstone team ${cleanName} (${code}).`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/** UPDATE a team's name, project, and optional period deadlines (the code never changes). */
export async function updateTeam(code, v, actor = {}) {
  const normalized = code.trim().toUpperCase();
  const path = `teams/${normalized}`;
  const cleanName = v.name.trim().slice(0, MAX_NAME);
  const payload = {
    name: cleanName,
    project: v.project.trim().slice(0, MAX_PROJECT),
  };
  if ('midtermDeadline' in v) {
    payload.midtermDeadline = toTimestampOrNull(v.midtermDeadline);
  }
  if ('finalDeadline' in v) {
    payload.finalDeadline = toTimestampOrNull(v.finalDeadline);
  }
  try {
    await updateDoc(doc(db, 'teams', normalized), payload);
    await recordAuditLogSafe({
      action: 'team_updated',
      category: 'team',
      actorId: actor.uid || auth.currentUser?.uid || '',
      actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: actor.uid || auth.currentUser?.uid || undefined,
      teamId: normalized,
      term: null,
      targetId: normalized,
      targetLabel: cleanName,
      details: `Updated team ${cleanName} (${normalized}) details.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** UPDATE or CLEAR the deadline for one evaluation period on a single team. */
export async function updateTeamDeadline(code, term, deadlineDate, actor = {}) {
  const normalized = code.trim().toUpperCase();
  const path = `teams/${normalized}`;
  const field = deadlineFieldForTerm(term);
  const ts = toTimestampOrNull(deadlineDate);
  try {
    await updateDoc(doc(db, 'teams', normalized), { [field]: ts });
    const label = ts ? formatDeadlineLabel(deadlineDate) : 'cleared';
    await recordAuditLogSafe({
      action: 'team_updated',
      category: 'team',
      actorId: actor.uid || auth.currentUser?.uid || '',
      actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: actor.uid || auth.currentUser?.uid || undefined,
      teamId: normalized,
      term,
      targetId: normalized,
      targetLabel: actor.teamName || normalized,
      details: ts
        ? `Set ${term} deadline for ${actor.teamName || normalized} to ${label}.`
        : `Cleared ${term} deadline for ${actor.teamName || normalized}.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** Batch UPDATE or CLEAR the deadline for one evaluation period across multiple adviser teams. */
export async function updateAllTeamsDeadline(teams, term, deadlineDate, actor = {}) {
  const uniqueTeams = teams.filter((t) => t?.code);
  if (!uniqueTeams.length) return;
  const field = deadlineFieldForTerm(term);
  const ts = toTimestampOrNull(deadlineDate);
  const path = `teams/${uniqueTeams[0].code}`;
  try {
    const batch = writeBatch(db);
    for (const t of uniqueTeams) {
      batch.update(doc(db, 'teams', t.code), { [field]: ts });
    }
    await batch.commit();

    const label = ts ? formatDeadlineLabel(deadlineDate) : 'cleared';
    await Promise.all(
      uniqueTeams.map((t) =>
        recordAuditLogSafe({
          action: 'team_updated',
          category: 'team',
          actorId: actor.uid || auth.currentUser?.uid || '',
          actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
          actorRole: 'adviser',
          adviserId: actor.uid || auth.currentUser?.uid || undefined,
          teamId: t.code,
          term,
          targetId: t.code,
          targetLabel: t.name || t.code,
          details: ts
            ? `Set ${term} deadline for ${t.name || t.code} to ${label}.`
            : `Cleared ${term} deadline for ${t.name || t.code}.`,
        }),
      ),
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** DELETE a team with everything that belongs to it (evaluations, memberships). */
export async function deleteTeamCascade(code, actor = {}) {
  const normalized = code.trim().toUpperCase();
  const path = `teams/${normalized}`;
  try {
    const teamSnap = await getDoc(doc(db, 'teams', normalized)).catch(() => null);
    const teamData = teamSnap?.exists() ? teamSnap.data() : null;
    const teamName = String(teamData?.name ?? actor.teamName ?? normalized);
    const adviserId = String(teamData?.adviserId ?? actor.uid ?? auth.currentUser?.uid ?? '');

    const [evals, members, gradeCfgs] = await Promise.all([
      getDocs(query(collection(db, 'evaluations'), where('teamId', '==', normalized))),
      getDocs(query(collection(db, 'users'), where('teamId', '==', normalized))),
      adviserId
        ? getDocs(
            query(
              collection(db, 'gradeConfigs'),
              where('adviserId', '==', adviserId),
              where('teamId', '==', normalized),
            ),
          )
        : Promise.resolve({ docs: [] }),
    ]);
    const batch = writeBatch(db);
    evals.docs.forEach((d) => batch.delete(d.ref));
    gradeCfgs.docs.forEach((d) => batch.delete(d.ref));
    members.docs.forEach((d) => batch.update(d.ref, { teamId: null }));
    batch.delete(doc(db, 'teams', normalized));
    await batch.commit();

    await recordAuditLogSafe({
      action: 'team_deleted',
      category: 'team',
      actorId: actor.uid || adviserId,
      actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId,
      teamId: normalized,
      term: null,
      targetId: normalized,
      targetLabel: teamName,
      details: `Deleted team ${teamName} (${normalized}) and ${evals.size} evaluation(s).`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

/** Remove a student from a team and delete every evaluation they gave or received. */
export async function removeMember(teamCode, uid, actor = {}) {
  const normalized = teamCode.trim().toUpperCase();
  const path = `users/${uid}`;
  try {
    const col = collection(db, 'evaluations');
    const [memberSnap, given, received] = await Promise.all([
      getDoc(doc(db, 'users', uid)).catch(() => null),
      getDocs(query(col, where('teamId', '==', normalized), where('evaluatorId', '==', uid))),
      getDocs(query(col, where('teamId', '==', normalized), where('evaluateeId', '==', uid))),
    ]);
    const memberName = String(memberSnap?.exists() ? memberSnap.data()?.name : actor.memberName || 'Student');

    const batch = writeBatch(db);
    const seen = new Set();
    [...given.docs, ...received.docs].forEach((d) => {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        batch.delete(d.ref);
      }
    });
    batch.update(doc(db, 'users', uid), { teamId: null });
    await batch.commit();

    await recordAuditLogSafe({
      action: 'member_removed',
      category: 'member',
      actorId: actor.uid || auth.currentUser?.uid || '',
      actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: actor.uid || auth.currentUser?.uid || undefined,
      teamId: normalized,
      term: null,
      targetId: uid,
      targetLabel: memberName,
      details: `Removed ${memberName} from ${normalized} (${seen.size} evaluation(s) cleared).`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}
