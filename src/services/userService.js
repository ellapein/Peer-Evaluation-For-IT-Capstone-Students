import { updateProfile as updateAuthProfile } from 'firebase/auth';
import {
  collection,
  deleteDoc,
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
} from 'firebase/firestore';
import { isValidAvatarUrl } from '../lib/avatarImage';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { MAX_NAME } from '../lib/peer';
import { recordAuditLogSafe } from './auditLogService';

export const toProfile = (uid, data) => ({
  uid,
  name: String(data.name ?? ''),
  email: String(data.email ?? ''),
  role: data.role === 'adviser' ? 'adviser' : 'student',
  studentId: data.studentId ?? null,
  teamId: data.teamId ?? null,
  projectRole: String(data.projectRole ?? 'Member'),
  photoUrl: typeof data.photoUrl === 'string' && isValidAvatarUrl(data.photoUrl) ? data.photoUrl : null,
  deadlineRemindersEnabled: data.deadlineRemindersEnabled !== false,
});

/** READ one user profile. */
export async function getProfile(uid) {
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    return snap.exists() ? toProfile(snap.id, snap.data()) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

/** REAL-TIME subscription to a single user profile. */
export function subscribeProfile(uid, onData, onError) {
  const path = `users/${uid}`;
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      onData(snap.exists() ? toProfile(snap.id, snap.data()) : null);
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

/** READ all students of a team (name-sorted). */
export async function listTeamStudents(teamId, options) {
  const path = 'users';
  const q = query(collection(db, 'users'), where('teamId', '==', teamId));
  try {
    const snap = options?.fromServer
      ? await getDocsFromServer(q).catch((err) => {
          if (err?.code === 'unavailable') return getDocs(q);
          throw err;
        })
      : await getDocs(q);
    return snap.docs
      .map((d) => toProfile(d.id, d.data()))
      .filter((u) => u.role === 'student')
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/** REAL-TIME subscription to all students of a team. */
export function subscribeTeamStudents(teamId, onData, onError) {
  const path = 'users';
  return onSnapshot(
    query(collection(db, 'users'), where('teamId', '==', teamId)),
    (snap) => {
      const students = snap.docs
        .map((d) => toProfile(d.id, d.data()))
        .filter((u) => u.role === 'student')
        .sort((a, b) => a.name.localeCompare(b.name));
      onData(students);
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

/** READ all students across multiple adviser-owned teams. */
export async function listTeamStudentsForTeams(teamCodes, options) {
  const uniqueCodes = Array.from(new Set(teamCodes.filter(Boolean)));
  if (uniqueCodes.length === 0) return {};

  const entries = await Promise.all(
    uniqueCodes.map(async (code) => [code, await listTeamStudents(code, options)]),
  );
  return Object.fromEntries(entries);
}

/** REAL-TIME subscription to all students across multiple adviser-owned teams. */
export function subscribeTeamStudentsForTeams(teamCodes, onData, onError) {
  const uniqueCodes = Array.from(new Set(teamCodes.filter(Boolean)));
  if (uniqueCodes.length === 0) {
    onData({});
    return () => {};
  }

  const byTeam = {};
  const loaded = new Set();
  const unsubs = [];

  for (const code of uniqueCodes) {
    byTeam[code] = [];
    const unsub = subscribeTeamStudents(
      code,
      (students) => {
        byTeam[code] = students;
        loaded.add(code);
        if (loaded.size === uniqueCodes.length) {
          onData({ ...byTeam });
        }
      },
      onError,
    );
    unsubs.push(unsub);
  }

  return () => {
    for (const unsub of unsubs) {
      unsub();
    }
  };
}

async function syncAuthProfile(uid, name, photoUrl) {
  const user = auth.currentUser;
  if (!user || user.uid !== uid) return;
  const authUpdate = { displayName: name };
  if (photoUrl === null) {
    authUpdate.photoURL = '';
  } else if (typeof photoUrl === 'string' && photoUrl.startsWith('https://')) {
    authUpdate.photoURL = photoUrl;
  }
  await updateAuthProfile(user, authUpdate).catch(() => undefined);
}

/** UPDATE own student profile (name, project role, and optional profile picture). */
export async function updateProfile(uid, fields) {
  const path = `users/${uid}`;
  const trimmedName = fields.name.trim().slice(0, MAX_NAME);
  const payload = {
    name: trimmedName,
    projectRole: fields.projectRole,
  };
  if (fields.photoUrl !== undefined) {
    if (!isValidAvatarUrl(fields.photoUrl)) {
      throw new Error('Selected profile picture is invalid or too large.');
    }
    payload.photoUrl = fields.photoUrl ?? null;
  }
  try {
    let teamId = fields.teamId ?? null;
    if (!teamId) {
      const current = await getDoc(doc(db, 'users', uid)).catch(() => null);
      if (current?.exists()) teamId = current.data()?.teamId ?? null;
    }

    await updateDoc(doc(db, 'users', uid), payload);
    await syncAuthProfile(uid, trimmedName, fields.photoUrl);

    if (teamId) {
      await recordAuditLogSafe({
        action: 'profile_updated',
        category: 'account',
        actorId: uid,
        actorName: trimmedName,
        actorRole: 'student',
        teamId,
        term: null,
        targetId: uid,
        targetLabel: trimmedName,
        details: `${trimmedName} updated their profile (${fields.projectRole}).`,
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** UPDATE own adviser display name and optional profile picture. */
export async function updateAdviserName(uid, name, photoUrl) {
  const path = `users/${uid}`;
  const trimmedName = name.trim().slice(0, MAX_NAME);
  const payload = {
    name: trimmedName,
  };
  if (photoUrl !== undefined) {
    if (!isValidAvatarUrl(photoUrl)) {
      throw new Error('Selected profile picture is invalid or too large.');
    }
    payload.photoUrl = photoUrl ?? null;
  }
  try {
    await updateDoc(doc(db, 'users', uid), payload);
    await syncAuthProfile(uid, trimmedName, photoUrl);
    await recordAuditLogSafe({
      action: 'profile_updated',
      category: 'account',
      actorId: uid,
      actorName: trimmedName,
      actorRole: 'adviser',
      adviserId: uid,
      teamId: null,
      term: null,
      targetId: uid,
      targetLabel: trimmedName,
      details: `${trimmedName} updated their adviser profile.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** Unified helper for any signed-in account (student or adviser) to update name, role, and profile photo. */
export async function updateAccountProfile(uid, role, fields) {
  if (role === 'adviser') {
    await updateAdviserName(uid, fields.name, fields.photoUrl);
    return;
  }
  await updateProfile(uid, {
    name: fields.name,
    projectRole: fields.projectRole ?? 'Member',
    photoUrl: fields.photoUrl,
    teamId: fields.teamId,
  });
}

/** UPDATE student email deadline notification opt-in/out preference. */
export async function updateNotificationPreference(uid, enabled) {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), { deadlineRemindersEnabled: Boolean(enabled) });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** UPDATE own team (only allowed while the student has no team). */
export async function joinTeam(uid, teamCode, actorName) {
  const path = `users/${uid}`;
  const normalized = teamCode.trim().toUpperCase();
  try {
    await updateDoc(doc(db, 'users', uid), { teamId: normalized });
    const name = actorName || auth.currentUser?.displayName || 'Student';
    await recordAuditLogSafe({
      action: 'member_joined',
      category: 'member',
      actorId: uid,
      actorName: name,
      actorRole: 'student',
      teamId: normalized,
      term: null,
      targetId: uid,
      targetLabel: name,
      details: `${name} joined team ${normalized}.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

/** REAL-TIME subscription to adviser invites (advisers / bootstrap admin only). */
export function subscribeAdviserInvites(onData, onError) {
  const path = 'adviserInvites';
  return onSnapshot(
    collection(db, 'adviserInvites'),
    (snap) => {
      const list = snap.docs
        .map((d) => {
          const data = d.data();
          return {
            email: String(data.email ?? d.id),
            addedBy: String(data.addedBy ?? ''),
            createdAt: data.createdAt instanceof Timestamp ? data.createdAt.toDate() : null,
          };
        })
        .sort((a, b) => a.email.localeCompare(b.email));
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

/** CREATE an adviser invite record. */
export async function addAdviserInvite(email, addedBy, actorName) {
  const normalized = email.trim().toLowerCase();
  const path = `adviserInvites/${normalized}`;
  try {
    await setDoc(doc(db, 'adviserInvites', normalized), {
      email: normalized,
      addedBy,
      createdAt: serverTimestamp(),
    });
    await recordAuditLogSafe({
      action: 'adviser_invite_added',
      category: 'account',
      actorId: addedBy,
      actorName: actorName || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: addedBy,
      teamId: null,
      term: null,
      targetId: normalized,
      targetLabel: normalized,
      details: `Approved ${normalized} for adviser registration.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/** DELETE an adviser invite record. */
export async function removeAdviserInvite(email, actor = {}) {
  const normalized = email.trim().toLowerCase();
  const path = `adviserInvites/${normalized}`;
  try {
    await deleteDoc(doc(db, 'adviserInvites', normalized));
    const actorId = actor.uid || auth.currentUser?.uid || '';
    await recordAuditLogSafe({
      action: 'adviser_invite_removed',
      category: 'account',
      actorId,
      actorName: actor.name || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: actorId,
      teamId: null,
      term: null,
      targetId: normalized,
      targetLabel: normalized,
      details: `Revoked adviser invite for ${normalized}.`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
