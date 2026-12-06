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
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { evaluationId, MAX_COMMENT } from '../lib/peer';
import { recordAuditLogSafe } from './auditLogService';

const toDate = (v) => (v instanceof Timestamp ? v.toDate() : null);

const toEvaluation = (id, d) => ({
  id,
  teamId: String(d.teamId),
  term: d.term === 'Final' ? 'Final' : 'Midterm',
  evaluatorId: String(d.evaluatorId),
  evaluateeId: String(d.evaluateeId),
  ratings: d.ratings,
  strengths: String(d.strengths ?? ''),
  improvements: String(d.improvements ?? ''),
  createdAt: toDate(d.createdAt),
  updatedAt: toDate(d.updatedAt),
});

/**
 * READ – evaluations the signed-in student WROTE.
 * PRIVACY: this query is the only evaluation query a student ever runs, and the Firestore
 * Security Rules refuse any read where evaluatorId is not the signed-in user.
 */
export async function listWrittenBy(evaluatorId) {
  const path = 'evaluations';
  try {
    const snap = await getDocs(query(collection(db, 'evaluations'), where('evaluatorId', '==', evaluatorId)));
    return snap.docs
      .map((d) => toEvaluation(d.id, d.data()))
      .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/** REAL-TIME subscription to evaluations written by the signed-in student. */
export function subscribeWrittenBy(evaluatorId, onData, onError) {
  const path = 'evaluations';
  return onSnapshot(
    query(collection(db, 'evaluations'), where('evaluatorId', '==', evaluatorId)),
    (snap) => {
      const list = snap.docs
        .map((d) => toEvaluation(d.id, d.data()))
        .sort((a, b) => (b.updatedAt?.getTime() ?? 0) - (a.updatedAt?.getTime() ?? 0));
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

export async function getWritten(evaluatorId, evaluateeId, term) {
  const id = evaluationId(evaluatorId, evaluateeId, term);
  const path = `evaluations/${id}`;
  try {
    const snap = await getDocs(query(collection(db, 'evaluations'), where('evaluatorId', '==', evaluatorId)));
    const match = snap.docs.find((d) => d.id === id);
    return match ? toEvaluation(match.id, match.data()) : null;
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

/** CREATE or UPDATE (one evaluation per evaluator + teammate + term). */
export async function saveEvaluation(input) {
  const id = evaluationId(input.evaluatorId, input.evaluateeId, input.term);
  const ref = doc(db, 'evaluations', id);
  const path = `evaluations/${id}`;
  const strengths = input.strengths.trim().slice(0, MAX_COMMENT);
  const improvements = input.improvements.trim().slice(0, MAX_COMMENT);
  try {
    let alreadyExists = typeof input.isEditing === 'boolean' ? input.isEditing : null;
    if (alreadyExists === null) {
      const snap = await getDocs(query(collection(db, 'evaluations'), where('evaluatorId', '==', input.evaluatorId)));
      alreadyExists = snap.docs.some((d) => d.id === id);
    }
    const evaluateeLabel = input.evaluateeName || 'Teammate';
    const actorName = input.actorName || auth.currentUser?.displayName || 'Student';

    if (alreadyExists) {
      await updateDoc(ref, {
        ratings: input.ratings,
        strengths,
        improvements,
        updatedAt: serverTimestamp(),
      });
      await recordAuditLogSafe({
        action: 'evaluation_updated',
        category: 'evaluation',
        actorId: input.evaluatorId,
        actorName,
        actorRole: 'student',
        teamId: input.teamId,
        term: input.term,
        targetId: id,
        targetLabel: evaluateeLabel,
        details: `Updated ${input.term} peer evaluation for ${evaluateeLabel}.`,
      });
      return 'updated';
    }
    await setDoc(ref, {
      teamId: input.teamId,
      term: input.term,
      evaluatorId: input.evaluatorId,
      evaluateeId: input.evaluateeId,
      ratings: input.ratings,
      strengths,
      improvements,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    await recordAuditLogSafe({
      action: 'evaluation_submitted',
      category: 'evaluation',
      actorId: input.evaluatorId,
      actorName,
      actorRole: 'student',
      teamId: input.teamId,
      term: input.term,
      targetId: id,
      targetLabel: evaluateeLabel,
      details: `Submitted ${input.term} peer evaluation for ${evaluateeLabel}.`,
    });
    return 'created';
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

/** DELETE an evaluation (by author student or owning adviser). */
export async function deleteEvaluation(id, context = {}) {
  const path = `evaluations/${id}`;
  try {
    const ref = doc(db, 'evaluations', id);
    let existingData = null;
    if (!context.teamId || !context.term) {
      const snap = await getDoc(ref).catch(() => null);
      if (snap?.exists()) existingData = snap.data();
    }

    await deleteDoc(ref);

    const teamId = context.teamId ?? existingData?.teamId ?? null;
    const term = context.term ?? existingData?.term ?? null;
    const targetLabel = context.evaluateeName || 'Teammate';
    const actorId = context.actorId || auth.currentUser?.uid || '';
    const actorRole = context.actorRole === 'adviser' ? 'adviser' : 'student';
    const actorName = context.actorName || auth.currentUser?.displayName || (actorRole === 'adviser' ? 'Adviser' : 'Student');

    await recordAuditLogSafe({
      action: 'evaluation_deleted',
      category: 'evaluation',
      actorId,
      actorName,
      actorRole,
      adviserId: actorRole === 'adviser' ? actorId : undefined,
      teamId,
      term,
      targetId: id,
      targetLabel,
      details:
        actorRole === 'adviser'
          ? `Removed ${term ?? ''} evaluation by ${context.evaluatorName || 'student'} for ${targetLabel}.`.replace(/\s+/g, ' ')
          : `Deleted own ${term ?? ''} evaluation for ${targetLabel}.`.replace(/\s+/g, ' '),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

/** READ (adviser only) – every evaluation of a team in one term. */
export async function listForTeam(teamId, term, options) {
  const path = 'evaluations';
  const q = query(collection(db, 'evaluations'), where('teamId', '==', teamId), where('term', '==', term));
  try {
    const snap = options?.fromServer
      ? await getDocsFromServer(q).catch((err) => {
          if (err?.code === 'unavailable') return getDocs(q);
          throw err;
        })
      : await getDocs(q);
    return snap.docs.map((d) => toEvaluation(d.id, d.data()));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * READ (adviser only) – evaluations across all teams owned by the adviser for a given term,
 * using rule-compliant teamId-filtered queries so polling/refresh fetches live Firestore records.
 */
export async function listForTeams(teamCodes, term, options) {
  const uniqueCodes = Array.from(new Set(teamCodes.filter(Boolean)));
  if (uniqueCodes.length === 0) return {};

  const entries = await Promise.all(
    uniqueCodes.map(async (code) => [code, await listForTeam(code, term, options)]),
  );
  return Object.fromEntries(entries);
}

/** REAL-TIME subscription (adviser only) – every evaluation of a team in one term. */
export function subscribeForTeam(teamId, term, onData, onError) {
  const path = 'evaluations';
  return onSnapshot(
    query(collection(db, 'evaluations'), where('teamId', '==', teamId), where('term', '==', term)),
    (snap) => {
      onData(snap.docs.map((d) => toEvaluation(d.id, d.data())));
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

/**
 * REAL-TIME subscription (adviser only) – evaluations across all teams owned by the adviser
 * for a given term, using one rule-compliant teamId-filtered listener per team.
 */
export function subscribeForTeams(teamCodes, term, onData, onError) {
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
    const unsub = subscribeForTeam(
      code,
      term,
      (list) => {
        byTeam[code] = list;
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

/** READ (adviser only) – every evaluation of a team across all evaluation periods. */
export async function listAllTermsForTeam(teamId, options) {
  const path = 'evaluations';
  const q = query(collection(db, 'evaluations'), where('teamId', '==', teamId));
  try {
    const snap = options?.fromServer
      ? await getDocsFromServer(q).catch((err) => {
          if (err?.code === 'unavailable') return getDocs(q);
          throw err;
        })
      : await getDocs(q);
    return snap.docs.map((d) => toEvaluation(d.id, d.data()));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/**
 * READ (adviser only) – all-term evaluations across all teams owned by the adviser,
 * using rule-compliant teamId-filtered queries.
 */
export async function listAllTermsForTeams(teamCodes, options) {
  const uniqueCodes = Array.from(new Set(teamCodes.filter(Boolean)));
  if (uniqueCodes.length === 0) return {};

  const entries = await Promise.all(
    uniqueCodes.map(async (code) => [code, await listAllTermsForTeam(code, options)]),
  );
  return Object.fromEntries(entries);
}

/** REAL-TIME subscription (adviser only) – every evaluation of a team across all periods. */
export function subscribeAllTermsForTeam(teamId, onData, onError) {
  const path = 'evaluations';
  return onSnapshot(
    query(collection(db, 'evaluations'), where('teamId', '==', teamId)),
    (snap) => {
      onData(snap.docs.map((d) => toEvaluation(d.id, d.data())));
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

/**
 * REAL-TIME subscription (adviser only) – evaluations across all periods for all teams
 * owned by the adviser, using one rule-compliant teamId-filtered listener per team.
 */
export function subscribeAllTermsForTeams(teamCodes, onData, onError) {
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
    const unsub = subscribeAllTermsForTeam(
      code,
      (list) => {
        byTeam[code] = list;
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

