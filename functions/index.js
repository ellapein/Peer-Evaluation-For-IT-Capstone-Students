import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { defineInt, defineSecret, defineString } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import nodemailer from 'nodemailer';

const SMTP_HOST = defineString('SMTP_HOST', { default: 'smtp.gmail.com' });
const SMTP_PORT = defineInt('SMTP_PORT', { default: 587 });
const SMTP_USER = defineString('SMTP_USER', { default: '' });
const SMTP_PASS = defineSecret('SMTP_PASS');
const SMTP_FROM = defineString('SMTP_FROM', { default: 'PeerCheck <noreply@sorsu.edu.ph>' });
const APP_URL = defineString('APP_URL', { default: 'https://peer-to-apir-evaluation-capstone-pe-seven.vercel.app' });
const REMINDER_WINDOW_HOURS = defineInt('REMINDER_WINDOW_HOURS', { default: 24 });
const FIRESTORE_DATABASE_ID = defineString('FIRESTORE_DATABASE_ID', {
  default: 'ai-studio-107abc54-87d9-45b7-8eb4-8a0e2bf3c572',
});

function getDb() {
  const app = getApps().length ? getApp() : initializeApp();
  const databaseId = FIRESTORE_DATABASE_ID.value().trim();
  return databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDeadlinePht(date) {
  return new Intl.DateTimeFormat('en-PH', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Manila',
  }).format(date);
}

function createTransporter() {
  const user = SMTP_USER.value().trim();
  const pass = SMTP_PASS.value().trim();
  if (!user || !pass) {
    return null;
  }
  const port = SMTP_PORT.value();
  return nodemailer.createTransport({
    host: SMTP_HOST.value().trim(),
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

function buildReminderEmail({ studentName, teamName, teamCode, term, deadlineDate, remaining, totalMates, appUrl }) {
  const formattedDeadline = formatDeadlinePht(deadlineDate);
  const firstName = String(studentName || 'Student').split(' ')[0];
  const subject = `[PeerCheck] ${term} Peer Evaluation Closing Soon — ${teamName}`;
  const loginLink = `${appUrl.replace(/\/$/, '')}/dashboard?term=${encodeURIComponent(term)}`;

  const text = [
    `Hello ${firstName},`,
    '',
    `Your ${term} capstone peer evaluation period for ${teamName} (${teamCode}) is closing soon on ${formattedDeadline} (PHT).`,
    `You still have ${remaining} of ${totalMates} teammate evaluation${remaining === 1 ? '' : 's'} left to submit.`,
    '',
    `Complete your evaluations here: ${loginLink}`,
    '',
    'Your feedback remains private and is visible only to your capstone adviser.',
    '',
    'Thanks,',
    'PeerCheck · SorSU CICT Bulan Campus',
  ].join('\n');

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1c1214; max-width: 560px; margin: 0 auto; line-height: 1.55;">
      <div style="background: #810504; color: #ffffff; padding: 18px 22px; border-radius: 10px 10px 0 0;">
        <h2 style="margin: 0; font-size: 18px;">PeerCheck — Evaluation Closing Soon</h2>
        <p style="margin: 4px 0 0; font-size: 13px; opacity: 0.9;">SorSU CICT Bulan Campus · IT Capstone</p>
      </div>
      <div style="border: 1px solid #e5dcde; border-top: 0; padding: 22px; border-radius: 0 0 10px 10px; background: #ffffff;">
        <p style="margin-top: 0;">Hello <strong>${escapeHtml(firstName)}</strong>,</p>
        <p>
          Your <strong>${escapeHtml(term)}</strong> peer evaluation period for
          <strong>${escapeHtml(teamName)}</strong> (<code>${escapeHtml(teamCode)}</code>) is closing on:
        </p>
        <p style="background: #f8f7f7; border: 1px solid #e5dcde; padding: 10px 14px; border-radius: 8px; font-weight: 700;">
          ${escapeHtml(formattedDeadline)} (PHT)
        </p>
        <p>
          You still have <strong>${remaining}</strong> of <strong>${totalMates}</strong> teammate evaluation${remaining === 1 ? '' : 's'} remaining.
        </p>
        <p style="margin: 22px 0;">
          <a href="${escapeHtml(loginLink)}" style="display: inline-block; background: #1d74e0; color: #ffffff; text-decoration: none; font-weight: 700; padding: 10px 18px; border-radius: 8px;">
            Complete Evaluations
          </a>
        </p>
        <p style="font-size: 13px; color: #5c4f52; margin-bottom: 0;">
          Your evaluations stay private—teammates can never view what you submit.
        </p>
      </div>
    </div>
  `;

  return { subject, text, html };
}

/**
 * Scheduled Cloud Function: runs every hour to email students whose Midterm or Final
 * peer evaluation deadline is within the configured closing window (default: 24 hours).
 */
export const sendDeadlineClosingReminders = onSchedule(
  {
    schedule: 'every 1 hours',
    timeZone: 'Asia/Manila',
    secrets: [SMTP_PASS],
  },
  async () => {
    const transporter = createTransporter();
    if (!transporter) {
      logger.warn('Skipping deadline reminder emails: SMTP_USER or SMTP_PASS is not configured.');
      return;
    }

    const db = getDb();
    const nowMs = Date.now();
    const windowMs = Math.max(1, REMINDER_WINDOW_HOURS.value()) * 60 * 60 * 1000;
    const cutoffMs = nowMs + windowMs;
    const fromAddress = SMTP_FROM.value().trim();
    const appUrl = APP_URL.value().trim();

    const teamsSnap = await db.collection('teams').get();
    let totalEmailsSent = 0;

    for (const teamDoc of teamsSnap.docs) {
      const team = teamDoc.data();
      const teamCode = teamDoc.id;

      const checks = [
        { term: 'Midterm', ts: team.midtermDeadline },
        { term: 'Final', ts: team.finalDeadline },
      ];

      for (const { term, ts } of checks) {
        if (!(ts instanceof Timestamp)) continue;
        const deadlineDate = ts.toDate();
        const deadlineMs = deadlineDate.getTime();
        if (deadlineMs <= nowMs || deadlineMs > cutoffMs) continue;

        const reminderId = `${teamCode}_${term}`;
        const reminderRef = db.collection('deadlineReminders').doc(reminderId);
        const reminderSnap = await reminderRef.get();
        if (reminderSnap.exists && reminderSnap.data()?.deadlineMs === deadlineMs) {
          continue;
        }

        const [studentsSnap, evalsSnap] = await Promise.all([
          db.collection('users').where('teamId', '==', teamCode).where('role', '==', 'student').get(),
          db.collection('evaluations').where('teamId', '==', teamCode).where('term', '==', term).get(),
        ]);

        const students = studentsSnap.docs.map((d) => ({ uid: d.id, ...d.data() }));
        const totalMates = Math.max(students.length - 1, 0);
        if (totalMates === 0) continue;

        const submittedByEvaluator = new Map();
        for (const evalDoc of evalsSnap.docs) {
          const ev = evalDoc.data();
          if (!ev?.evaluatorId || !ev?.evaluateeId) continue;
          if (!submittedByEvaluator.has(ev.evaluatorId)) {
            submittedByEvaluator.set(ev.evaluatorId, new Set());
          }
          submittedByEvaluator.get(ev.evaluatorId).add(ev.evaluateeId);
        }

        const recipients = [];
        for (const student of students) {
          if (!student.email || student.deadlineRemindersEnabled === false) continue;
          const completedSet = submittedByEvaluator.get(student.uid) ?? new Set();
          const completedMates = students.filter((m) => m.uid !== student.uid && completedSet.has(m.uid)).length;
          const remaining = Math.max(totalMates - completedMates, 0);
          if (remaining === 0) continue;

          const message = buildReminderEmail({
            studentName: student.name,
            teamName: team.name || teamCode,
            teamCode,
            term,
            deadlineDate,
            remaining,
            totalMates,
            appUrl,
          });

          try {
            await transporter.sendMail({
              from: fromAddress,
              to: student.email,
              subject: message.subject,
              text: message.text,
              html: message.html,
            });
            recipients.push(student.email);
            totalEmailsSent += 1;
          } catch (mailErr) {
            logger.error(`Failed sending reminder to ${student.email} (${reminderId}):`, mailErr);
          }
        }

        await reminderRef.set({
          teamId: teamCode,
          term,
          deadlineMs,
          deadlineAt: ts,
          recipientCount: recipients.length,
          sentAt: FieldValue.serverTimestamp(),
        });
      }
    }

    logger.info(`sendDeadlineClosingReminders completed. Emails sent: ${totalEmailsSent}`);
  },
);

/**
 * Firestore trigger: resets reminder lock if an adviser updates or reschedules
 * a team's Midterm or Final evaluation deadline so students get a fresh alert.
 */
export const resetDeadlineReminderOnChange = onDocumentUpdated(
  {
    document: 'teams/{teamCode}',
    database: 'ai-studio-107abc54-87d9-45b7-8eb4-8a0e2bf3c572',
  },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;

    const teamCode = event.params.teamCode;
    const db = getDb();
    const changed = [];

    const beforeMid = before.midtermDeadline instanceof Timestamp ? before.midtermDeadline.toMillis() : null;
    const afterMid = after.midtermDeadline instanceof Timestamp ? after.midtermDeadline.toMillis() : null;
    if (beforeMid !== afterMid) changed.push('Midterm');

    const beforeFinal = before.finalDeadline instanceof Timestamp ? before.finalDeadline.toMillis() : null;
    const afterFinal = after.finalDeadline instanceof Timestamp ? after.finalDeadline.toMillis() : null;
    if (beforeFinal !== afterFinal) changed.push('Final');

    await Promise.all(changed.map((term) => db.collection('deadlineReminders').doc(`${teamCode}_${term}`).delete()));
  },
);
