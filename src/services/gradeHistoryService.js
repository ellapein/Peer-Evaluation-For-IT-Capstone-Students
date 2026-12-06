import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  onSnapshot,
  query,
  serverTimestamp,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { transmuteToPhGrade } from '../lib/grading';

const toEntry = (id, d) => ({
  id,
  semester: String(d.semester ?? ''),
  courseCode: String(d.courseCode ?? ''),
  gradePercent: typeof d.gradePercent === 'number' ? d.gradePercent : 0,
  phGrade: String(d.phGrade ?? '3.00'),
  orderIndex: typeof d.orderIndex === 'number' ? d.orderIndex : 1,
  recordedBy: String(d.recordedBy ?? ''),
});

/** Real-time subscription to a student's recorded previous semester grades, ordered chronologically. */
export function subscribeStudentGradeHistory(uid, onData, onError) {
  const path = `users/${uid}/gradeHistory`;
  return onSnapshot(
    query(collection(db, 'users', uid, 'gradeHistory')),
    (snap) => {
      const list = snap.docs
        .map((d) => toEntry(d.id, d.data()))
        .sort((a, b) => a.orderIndex - b.orderIndex || a.semester.localeCompare(b.semester));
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

/** Validates and adds a previous semester grade record for the signed-in student. */
export async function addStudentGradeEntry(uid, { semester, courseCode, gradePercent, orderIndex }) {
  const cleanSemester = String(semester ?? '').trim().slice(0, 60);
  const cleanCourse = String(courseCode ?? '').trim().slice(0, 24);
  const numericGrade = Math.round(Math.min(100, Math.max(0, Number(gradePercent))) * 10) / 10;
  const cleanOrder = Math.min(100, Math.max(1, Math.round(Number(orderIndex) || 1)));
  const ph = transmuteToPhGrade(numericGrade);
  const path = `users/${uid}/gradeHistory`;

  try {
    await addDoc(collection(db, 'users', uid, 'gradeHistory'), {
      semester: cleanSemester,
      courseCode: cleanCourse,
      gradePercent: numericGrade,
      phGrade: ph.grade,
      orderIndex: cleanOrder,
      recordedBy: uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

/** Deletes a previous semester grade record owned by the signed-in student. */
export async function deleteStudentGradeEntry(uid, entryId) {
  const path = `users/${uid}/gradeHistory/${entryId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'gradeHistory', entryId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
