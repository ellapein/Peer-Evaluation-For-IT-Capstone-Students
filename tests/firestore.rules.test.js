/**
 * Verifies the privacy and integrity guarantees of firestore.rules.
 * Run with the Firebase Emulator Suite when Java 11+ and firebase-tools are available.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from '@firebase/rules-unit-testing';
import { collection, doc, getDoc, getDocs, query, serverTimestamp, setDoc, updateDoc, where } from 'firebase/firestore';

let env;
const ratings = { contribution: 4, quality: 4, communication: 4, teamwork: 4, reliability: 4, initiative: 4 };
const text = 'A helpful and specific comment here.';

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'peercheck-rules-test',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  });
});

afterAll(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users/adv'), {
      name: 'Adviser User',
      email: 'adv@x.com',
      role: 'adviser',
      studentId: null,
      teamId: null,
      projectRole: 'Capstone Adviser',
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'teams/CAP-A'), {
      name: 'Team A',
      project: 'Some capstone project',
      code: 'CAP-A',
      adviserId: 'adv',
      createdAt: serverTimestamp(),
    });
    for (const [idx, u] of ['ana', 'ben', 'cy'].entries()) {
      await setDoc(doc(db, `users/${u}`), {
        name: `Student ${u}`,
        email: `${u}@x.com`,
        role: 'student',
        studentId: `2023-010${idx + 1}`,
        teamId: 'CAP-A',
        projectRole: 'Member',
        createdAt: serverTimestamp(),
      });
    }
    await setDoc(doc(db, 'users/zed'), {
      name: 'Student Zed',
      email: 'zed@x.com',
      role: 'student',
      studentId: '2023-0199',
      teamId: 'CAP-OTHER',
      projectRole: 'Member',
      createdAt: serverTimestamp(),
    });
    await setDoc(doc(db, 'evaluations/ben_ana_Midterm'), {
      teamId: 'CAP-A',
      term: 'Midterm',
      evaluatorId: 'ben',
      evaluateeId: 'ana',
      ratings,
      strengths: text,
      improvements: text,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });
});

const evalData = (from, to) => ({
  teamId: 'CAP-A',
  term: 'Midterm',
  evaluatorId: from,
  evaluateeId: to,
  ratings,
  strengths: text,
  improvements: text,
  createdAt: serverTimestamp(),
  updatedAt: serverTimestamp(),
});

describe('privacy', () => {
  it('the author can read their own evaluation', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertSucceeds(getDoc(doc(db, 'evaluations/ben_ana_Midterm')));
  });

  it('the person who was evaluated can NOT read it', async () => {
    const db = env.authenticatedContext('ana').firestore();
    await assertFails(getDoc(doc(db, 'evaluations/ben_ana_Midterm')));
  });

  it('the evaluated person can NOT query evaluations about themselves', async () => {
    const db = env.authenticatedContext('ana').firestore();
    await assertFails(getDocs(query(collection(db, 'evaluations'), where('evaluateeId', '==', 'ana'))));
  });

  it('another teammate can NOT read it', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertFails(getDoc(doc(db, 'evaluations/ben_ana_Midterm')));
  });

  it('the team adviser can read all evaluations of the team', async () => {
    const db = env.authenticatedContext('adv').firestore();
    await assertSucceeds(
      getDocs(query(collection(db, 'evaluations'), where('teamId', '==', 'CAP-A'), where('term', '==', 'Midterm'))),
    );
  });

  it('a student can query only the evaluations they wrote', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertSucceeds(getDocs(query(collection(db, 'evaluations'), where('evaluatorId', '==', 'ben'))));
  });

  it('a student can check an uncreated evaluation they are authoring, while teammates cannot probe it', async () => {
    const cyDb = env.authenticatedContext('cy').firestore();
    const anaDb = env.authenticatedContext('ana').firestore();
    await assertSucceeds(getDoc(doc(cyDb, 'evaluations/cy_ana_Midterm')));
    await assertFails(getDoc(doc(anaDb, 'evaluations/cy_ana_Midterm')));
  });
});

describe('writing evaluations & integrity', () => {
  it('a student can evaluate a teammate', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertSucceeds(setDoc(doc(db, 'evaluations/cy_ana_Midterm'), evalData('cy', 'ana')));
  });

  it('a student can NOT evaluate themselves', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertFails(setDoc(doc(db, 'evaluations/cy_cy_Midterm'), evalData('cy', 'cy')));
  });

  it('a student can NOT evaluate someone from another team', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertFails(setDoc(doc(db, 'evaluations/cy_zed_Midterm'), evalData('cy', 'zed')));
  });

  it('a student can NOT write an evaluation as someone else', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertFails(setDoc(doc(db, 'evaluations/ben_cy_Midterm'), evalData('ben', 'cy')));
  });

  it('rejects ratings outside 1-5, short comments, and shadow ghost fields', async () => {
    const db = env.authenticatedContext('cy').firestore();
    await assertFails(setDoc(doc(db, 'evaluations/cy_ana_Midterm'), { ...evalData('cy', 'ana'), ratings: { ...ratings, quality: 6 } }));
    await assertFails(setDoc(doc(db, 'evaluations/cy_ana_Midterm'), { ...evalData('cy', 'ana'), strengths: 'short' }));
    await assertFails(setDoc(doc(db, 'evaluations/cy_ana_Midterm'), { ...evalData('cy', 'ana'), isVerified: true }));
  });

  it('an adviser cannot write evaluations', async () => {
    const db = env.authenticatedContext('adv').firestore();
    await assertFails(setDoc(doc(db, 'evaluations/adv_ana_Midterm'), evalData('adv', 'ana')));
  });
});

describe('accounts and teams', () => {
  it('a new user cannot make themselves an adviser without an invite', async () => {
    const db = env.authenticatedContext('newbie', { email: 'newbie@x.com' }).firestore();
    await assertFails(
      setDoc(doc(db, 'users/newbie'), {
        name: 'New Bie',
        email: 'newbie@x.com',
        role: 'adviser',
        studentId: null,
        teamId: null,
        projectRole: 'Capstone Adviser',
        createdAt: serverTimestamp(),
      }),
    );
  });

  it('a student cannot escalate their projectRole to Capstone Adviser', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertFails(updateDoc(doc(db, 'users/ben'), { projectRole: 'Capstone Adviser' }));
  });

  it('a student cannot read the adviser invite list', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertFails(getDoc(doc(db, 'adviserInvites/adv@x.com')));
  });

  it('a student cannot edit or delete a team', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertFails(
      setDoc(doc(db, 'teams/CAP-A'), {
        name: 'Hacked',
        project: 'Hacked project',
        code: 'CAP-A',
        adviserId: 'ben',
        createdAt: serverTimestamp(),
      }),
    );
  });
});

describe('auditLogs accountability & isolation', () => {
  const validLog = (actorId, adviserId = 'adv', teamId = 'CAP-A') => ({
    action: 'evaluation_submitted',
    category: 'evaluation',
    actorId,
    actorName: `Student ${actorId}`,
    actorRole: 'student',
    adviserId,
    teamId,
    term: 'Midterm',
    targetId: `${actorId}_ana_Midterm`,
    targetLabel: 'Student ana',
    details: 'Submitted Midterm evaluation for Student ana.',
    createdAt: serverTimestamp(),
  });

  it('allows a team student to append an evaluation audit log for their adviser', async () => {
    const db = env.authenticatedContext('ben').firestore();
    await assertSucceeds(setDoc(doc(db, 'auditLogs/log1'), validLog('ben')));
  });

  it('forbids students from reading auditLogs or spoofing actorId/adviserId', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'auditLogs/log_seed'), validLog('ben'));
    });

    const studentDb = env.authenticatedContext('ben').firestore();
    await assertFails(getDoc(doc(studentDb, 'auditLogs/log_seed')));
    await assertFails(getDocs(query(collection(studentDb, 'auditLogs'), where('adviserId', '==', 'adv'))));
    await assertFails(setDoc(doc(studentDb, 'auditLogs/log_spoof'), validLog('cy')));
    await assertFails(setDoc(doc(studentDb, 'auditLogs/log_adv'), validLog('ben', 'ben')));
  });

  it('allows the owning adviser to read their auditLogs and blocks updates/deletes', async () => {
    await env.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'auditLogs/log_seed'), validLog('ben'));
    });

    const advDb = env.authenticatedContext('adv').firestore();
    await assertSucceeds(getDocs(query(collection(advDb, 'auditLogs'), where('adviserId', '==', 'adv'))));
    await assertFails(updateDoc(doc(advDb, 'auditLogs/log_seed'), { details: 'Tampered' }));
  });
});

describe('team period deadlines', () => {
  it('allows the owning adviser to set valid timestamp deadlines and blocks students or invalid types', async () => {
    const advDb = env.authenticatedContext('adv').firestore();
    const stuDb = env.authenticatedContext('ben').firestore();

    await assertSucceeds(
      updateDoc(doc(advDb, 'teams/CAP-A'), {
        midtermDeadline: serverTimestamp(),
      }),
    );
    await assertFails(
      updateDoc(doc(advDb, 'teams/CAP-A'), {
        midtermDeadline: '2026-12-10',
      }),
    );
    await assertFails(
      updateDoc(doc(stuDb, 'teams/CAP-A'), {
        midtermDeadline: serverTimestamp(),
      }),
    );
  });
});

describe('gradeConfigs adviser isolation & validation', () => {
  const validConfig = {
    teamId: 'CAP-A',
    term: 'Midterm',
    adviserId: 'adv',
    teamGrade: 88.5,
    peerWeight: 20,
    passingGrade: 75,
    notes: 'Midterm defense base grade',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  it('allows the owning adviser to save and read team gradeConfigs and blocks students', async () => {
    const advDb = env.authenticatedContext('adv').firestore();
    const stuDb = env.authenticatedContext('ben').firestore();

    await assertSucceeds(getDoc(doc(advDb, 'gradeConfigs/CAP-A_Midterm')));
    await assertSucceeds(setDoc(doc(advDb, 'gradeConfigs/CAP-A_Midterm'), validConfig));
    await assertSucceeds(getDocs(query(collection(advDb, 'gradeConfigs'), where('adviserId', '==', 'adv'))));

    await assertFails(getDoc(doc(stuDb, 'gradeConfigs/CAP-A_Midterm')));
    await assertFails(setDoc(doc(stuDb, 'gradeConfigs/CAP-A_Final'), { ...validConfig, term: 'Final' }));
    await assertFails(setDoc(doc(advDb, 'gradeConfigs/CAP-A_Midterm'), { ...validConfig, peerWeight: 120 }));
  });
});

describe('student gradeHistory & deadlineReminders isolation', () => {
  const validSemester = {
    semester: '1st Sem 2024-2025',
    courseCode: 'IT 311',
    gradePercent: 90.5,
    phGrade: '1.50',
    orderIndex: 1,
    recordedBy: 'ben',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  it('allows students to manage own gradeHistory while blocking other teammates', async () => {
    const benDb = env.authenticatedContext('ben').firestore();
    const anaDb = env.authenticatedContext('ana').firestore();

    await assertSucceeds(setDoc(doc(benDb, 'users/ben/gradeHistory/sem1'), validSemester));
    await assertSucceeds(getDocs(collection(benDb, 'users/ben/gradeHistory')));
    await assertFails(getDoc(doc(anaDb, 'users/ben/gradeHistory/sem1')));
    await assertFails(setDoc(doc(anaDb, 'users/ben/gradeHistory/sem2'), { ...validSemester, recordedBy: 'ana' }));
    await assertFails(getDoc(doc(benDb, 'deadlineReminders/CAP-A_Midterm')));

    await assertSucceeds(updateDoc(doc(benDb, 'users/ben'), { deadlineRemindersEnabled: false }));
    await assertFails(updateDoc(doc(benDb, 'users/ben'), { deadlineRemindersEnabled: 'yes' }));
    await assertFails(updateDoc(doc(anaDb, 'users/ben'), { deadlineRemindersEnabled: true }));
  });
});

