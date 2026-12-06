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
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import { DEFAULT_GRADE_CONFIG, gradeConfigKey } from '../lib/grading';
import { recordAuditLogSafe } from './auditLogService';

const toDate = (v) => (v instanceof Timestamp ? v.toDate() : null);

const toGradeConfig = (id, d) => ({
  id,
  teamId: String(d.teamId ?? ''),
  term: d.term === 'Final' ? 'Final' : 'Midterm',
  adviserId: String(d.adviserId ?? ''),
  teamGrade: typeof d.teamGrade === 'number' ? d.teamGrade : DEFAULT_GRADE_CONFIG.teamGrade,
  peerWeight: typeof d.peerWeight === 'number' ? d.peerWeight : DEFAULT_GRADE_CONFIG.peerWeight,
  passingGrade: typeof d.passingGrade === 'number' ? d.passingGrade : DEFAULT_GRADE_CONFIG.passingGrade,
  notes: d.notes ? String(d.notes) : '',
  createdAt: toDate(d.createdAt),
  updatedAt: toDate(d.updatedAt),
});

function indexConfigsByKey(docs) {
  const map = {};
  for (const d of docs) {
    const cfg = toGradeConfig(d.id, d.data());
    map[gradeConfigKey(cfg.teamId, cfg.term)] = cfg;
  }
  return map;
}

/** READ all grade integration configs owned by the signed-in adviser. */
export async function listAdviserGradeConfigs(adviserId, options) {
  const path = 'gradeConfigs';
  const q = query(collection(db, 'gradeConfigs'), where('adviserId', '==', adviserId));
  try {
    const snap = options?.fromServer
      ? await getDocsFromServer(q).catch((err) => {
          if (err?.code === 'unavailable') return getDocs(q);
          throw err;
        })
      : await getDocs(q);
    return indexConfigsByKey(snap.docs);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

/** REAL-TIME subscription to all grade integration configs owned by the signed-in adviser. */
export function subscribeAdviserGradeConfigs(adviserId, onData, onError) {
  const path = 'gradeConfigs';
  return onSnapshot(
    query(collection(db, 'gradeConfigs'), where('adviserId', '==', adviserId)),
    (snap) => {
      onData(indexConfigsByKey(snap.docs));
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

/** CREATE or UPDATE a team's grade integration config for a given period. */
export async function saveGradeConfig({
  teamId,
  term,
  adviserId,
  teamGrade,
  peerWeight,
  passingGrade,
  notes = '',
  teamName = '',
  actorName = '',
}) {
  const normalizedTeam = String(teamId ?? '').trim().toUpperCase();
  const normalizedTerm = term === 'Final' ? 'Final' : 'Midterm';
  const id = gradeConfigKey(normalizedTeam, normalizedTerm);
  const path = `gradeConfigs/${id}`;
  const ref = doc(db, 'gradeConfigs', id);

  const cleanTeamGrade = Math.round(Math.min(100, Math.max(0, Number(teamGrade))) * 10) / 10;
  const cleanPeerWeight = Math.round(Math.min(100, Math.max(0, Number(peerWeight))));
  const cleanPassing = Math.round(Math.min(100, Math.max(0, Number(passingGrade))) * 10) / 10;
  const cleanNotes = String(notes ?? '').trim().slice(0, 300) || null;
  const uid = adviserId || auth.currentUser?.uid || '';

  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      await updateDoc(ref, {
        teamGrade: cleanTeamGrade,
        peerWeight: cleanPeerWeight,
        passingGrade: cleanPassing,
        notes: cleanNotes,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        teamId: normalizedTeam,
        term: normalizedTerm,
        adviserId: uid,
        teamGrade: cleanTeamGrade,
        peerWeight: cleanPeerWeight,
        passingGrade: cleanPassing,
        notes: cleanNotes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await recordAuditLogSafe({
      action: 'grade_config_saved',
      category: 'grade',
      actorId: uid,
      actorName: actorName || auth.currentUser?.displayName || 'Adviser',
      actorRole: 'adviser',
      adviserId: uid,
      teamId: normalizedTeam,
      term: normalizedTerm,
      targetId: id,
      targetLabel: teamName || normalizedTeam,
      details: `Saved ${normalizedTerm} grade integration for ${teamName || normalizedTeam} (Base ${cleanTeamGrade.toFixed(1)}%, Peer weight ${cleanPeerWeight}%).`,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}
