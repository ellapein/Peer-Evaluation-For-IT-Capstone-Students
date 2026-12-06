import {
  createUserWithEmailAndPassword,
  deleteUser,
  getRedirectResult,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { auth, db, getAuthEnvironmentInfo, googleProvider } from '../lib/firebase';
import { isValidAvatarUrl } from '../lib/avatarImage';
import { MAX_NAME } from '../lib/peer';
import { recordAuditLogSafe } from './auditLogService';

/** Turns Firebase error codes and structured JSON Firestore errors into friendly messages. */
export function friendlyError(err) {
  const code = err?.code ?? '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-email':
      return 'Email or password is incorrect, or that account has not been created yet. Create an account first or use "Continue with Google".';
    case 'auth/email-already-in-use':
      return 'That email is already registered. Try signing in instead.';
    case 'auth/weak-password':
      return 'Password must be at least 8 characters.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a moment and try again.';
    case 'auth/popup-closed-by-user':
      return 'Google sign-in window was closed before completing. Please try again.';
    case 'auth/cancelled-popup-request':
      return 'A Google sign-in window is already open. Finish or close it, then try again.';
    case 'auth/popup-blocked':
      return 'Your browser blocked the Google sign-in popup. Allow popups for this site and click "Continue with Google" again.';
    case 'auth/unauthorized-domain': {
      const { hostname } = getAuthEnvironmentInfo();
      const host = hostname || 'this domain';
      return `The domain "${host}" is not authorized for Google sign-in in Firebase Console yet. Add "${host}" under Authentication > Settings > Authorized domains.`;
    }
    case 'auth/operation-not-supported-in-this-environment':
    case 'auth/web-storage-unsupported':
      return 'Google sign-in could not access browser storage in this frame. Open the app in its own browser tab or allow third-party cookies for Firebase Auth.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using a different sign-in method.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled in Firebase Console yet. Enable it under Authentication > Sign-in method.';
    case 'auth/network-request-failed':
    case 'unavailable':
      return 'Network problem. Please check your internet connection.';
    case 'permission-denied':
      return 'You do not have permission to do that.';
    default: {
      if (err instanceof Error && err.message) {
        if (err.message.startsWith('{') && err.message.includes('operationType')) {
          try {
            const parsed = JSON.parse(err.message);
            if (parsed.error?.toLowerCase().includes('permission')) {
              return 'You do not have permission to access or update that record.';
            }
          } catch {
            // fall through
          }
        }
        return code ? `${err.message} (${code})` : err.message;
      }
      return code ? `Sign-in failed (${code}). Please try again.` : 'Something went wrong. Please try again.';
    }
  }
}

export async function login(email, password) {
  await signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password);
}

/**
 * Signs in via Google OAuth.
 * Uses popup flow by default (allowlisted across AI Studio preview origins) and falls back
 * to redirect flow when popups are blocked outside embedded frames.
 */
export async function loginWithGoogle() {
  googleProvider.setCustomParameters({ prompt: 'select_account' });
  try {
    const cred = await signInWithPopup(auth, googleProvider);
    return cred.user;
  } catch (err) {
    const code = err?.code ?? '';
    const { isEmbeddedFrame } = getAuthEnvironmentInfo();
    if (!isEmbeddedFrame && code === 'auth/popup-blocked') {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw err;
  }
}

export async function completeGoogleRedirect() {
  const result = await getRedirectResult(auth);
  return result?.user ?? null;
}

export const logout = () => signOut(auth);

/** Sends Firebase's password-reset email (works only for registered addresses; the caller shows a neutral message). */
export const sendResetEmail = (email) =>
  sendPasswordResetEmail(auth, email.trim().toLowerCase());

/**
 * CREATE a student profile in Firestore for an already authenticated Firebase Auth user.
 */
export async function completeStudentProfile(user, v) {
  const teamId = v.teamCode.trim().toUpperCase();
  const team = await getDoc(doc(db, 'teams', teamId));
  if (!team.exists()) {
    throw new Error(
      'We could not find a team with that code. Ask your adviser or team leader for the correct code.',
    );
  }
  const initialPhoto = user.photoURL && isValidAvatarUrl(user.photoURL) ? user.photoURL : null;
  const cleanName = v.name.trim().slice(0, MAX_NAME);
  await setDoc(doc(db, 'users', user.uid), {
    name: cleanName,
    email: (user.email ?? '').trim().toLowerCase(),
    role: 'student',
    studentId: v.studentId.trim(),
    teamId,
    projectRole: 'Member',
    photoUrl: initialPhoto,
    deadlineRemindersEnabled: true,
    createdAt: serverTimestamp(),
  });
  await recordAuditLogSafe({
    action: 'member_joined',
    category: 'member',
    actorId: user.uid,
    actorName: cleanName,
    actorRole: 'student',
    adviserId: String(team.data()?.adviserId ?? ''),
    teamId,
    term: null,
    targetId: user.uid,
    targetLabel: cleanName,
    details: `${cleanName} joined team ${teamId}.`,
  });
}

/**
 * CREATE an adviser profile in Firestore for an already authenticated Firebase Auth user.
 */
export async function completeAdviserProfile(user, v) {
  const initialPhoto = user.photoURL && isValidAvatarUrl(user.photoURL) ? user.photoURL : null;
  try {
    await setDoc(doc(db, 'users', user.uid), {
      name: v.name.trim().slice(0, MAX_NAME),
      email: (user.email ?? '').trim().toLowerCase(),
      role: 'adviser',
      studentId: null,
      teamId: null,
      projectRole: 'Capstone Adviser',
      photoUrl: initialPhoto,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    if (err?.code === 'permission-denied') {
      throw new Error(
        'This email has not been approved as an adviser. Ask the administrator to add it to the invite list.',
      );
    }
    throw err;
  }
}

/**
 * CREATE a student account: Firebase Auth user + users/{uid} profile in Firestore.
 * If anything fails after the Auth user exists, the Auth user is removed so no orphan account is left.
 */
export async function registerStudent(v) {
  const cred = await createUserWithEmailAndPassword(auth, v.email.trim().toLowerCase(), v.password);
  try {
    await completeStudentProfile(cred.user, {
      name: v.name,
      studentId: v.studentId,
      teamCode: v.teamCode,
    });
  } catch (err) {
    await deleteUser(cred.user).catch(() => undefined);
    throw err;
  }
  return cred.user.uid;
}

/**
 * CREATE an adviser account. Firestore rules only accept it when the email was pre-approved
 * in the `adviserInvites` collection or matches the verified bootstrap administrator.
 */
export async function registerAdviser(v) {
  const cred = await createUserWithEmailAndPassword(auth, v.email.trim().toLowerCase(), v.password);
  try {
    await completeAdviserProfile(cred.user, { name: v.name });
  } catch (err) {
    await deleteUser(cred.user).catch(() => undefined);
    throw err;
  }
  return cred.user.uid;
}
