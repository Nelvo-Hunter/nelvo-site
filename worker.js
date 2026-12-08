/**
 * Cloudflare Worker — Nelvo site.
 *
 * Handles dynamic routes and falls through to static assets for everything else.
 * Goes at the repo root, alongside index.html.
 *
 * Dynamic routes:
 *   POST /api/growth-map-submit   — introduction survey (scored, named)
 *   POST /api/feedback-submit     — post-session feedback (ANONYMOUS, no PII)
 *   POST /api/testimonial-submit  — post-session testimonial (named, opt-in)
 *   POST /api/availability-submit — event availability poll (named, availability.html)
 *   GET  /work-brain/download     — the newest Work Brain release's zip, fetched from the private repo
 *
 * Required environment variable (Cloudflare → Workers & Pages → Settings → Variables and Secrets):
 *   RESEND_API_KEY  — the Resend API key (re_...)
 *
 * WORK_BRAIN_TOKEN — a GitHub fine-grained token, read-only Contents on Nelvo-Hunter/work-brain only.
 *   Without it /work-brain/download shows a "not available" page and emails NOTIFY_EMAIL.
 *
 * Optional environment variables:
 *   NOTIFY_EMAIL    — destination address (defaults to hunter@nelvo.ca)
 *   FROM_EMAIL      — sender address (defaults to "Nelvo Forms <forms@nelvo.ca>")
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // ─── /api/growth-map-submit ─────────────────────────
    if (url.pathname === '/api/growth-map-submit') {
      if (request.method === 'POST') {
        return handleGrowthMapSubmit(request, env);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── /api/feedback-submit (anonymous) ───────────────
    if (url.pathname === '/api/feedback-submit') {
      if (request.method === 'POST') {
        return handleFeedbackSubmit(request, env);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── /api/testimonial-submit (named) ────────────────
    if (url.pathname === '/api/testimonial-submit') {
      if (request.method === 'POST') {
        return handleTestimonialSubmit(request, env);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── /api/availability-submit (event scheduling) ────
    if (url.pathname === '/api/availability-submit') {
      if (request.method === 'POST') {
        return handleAvailabilitySubmit(request, env);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── /api/ai-night-feedback-submit (anonymous) ──────
    if (url.pathname === '/api/ai-night-feedback-submit') {
      if (request.method === 'POST') {
        return handleAiNightFeedbackSubmit(request, env);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── /work-brain/download (the pack, from its private repo) ─
    if (url.pathname === '/work-brain/download' || url.pathname === '/work-brain/download/') {
      if (request.method === 'GET' || request.method === 'HEAD') {
        return handleWorkBrainDownload(request, env, ctx);
      }
      return new Response('Method Not Allowed', { status: 405 });
    }

    // ─── Fall through to static assets ──────────────────
    return env.ASSETS.fetch(request);
  },
};

// ─────────────────────────────────────────────────────────
// Growth Map submission handler (v2)
// ─────────────────────────────────────────────────────────

async function handleGrowthMapSubmit(request, env) {
  // Parse body
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    return jsonError('Invalid JSON payload', 400);
  }

  const { respondent, responses, breadth, profile, submittedAt } = payload || {};
  if (!respondent || !responses) {
    return jsonError('Missing required fields', 400);
  }

  // Validate respondent fields
  const required = ['name', 'email', 'organization', 'role'];
  for (const f of required) {
    if (!respondent[f] || typeof respondent[f] !== 'string') {
      return jsonError(`Missing respondent field: ${f}`, 400);
    }
  }

  // Validate answers (Q1-Q10, integers 1-5)
  for (let i = 1; i <= 10; i++) {
    const v = responses[`q${i}`];
    if (!Number.isInteger(v) || v < 1 || v > 5) {
      return jsonError(`Invalid answer for q${i}`, 400);
    }
  }

  // Validate breadth (B-A4): array of category strings
  if (!Array.isArray(breadth) || breadth.length === 0 || breadth.length > 9) {
    return jsonError('Invalid breadth selection', 400);
  }
  const breadthClean = breadth.map((s) => String(s).slice(0, 120));
  const breadthCount = breadthClean.includes('None') ? 0 : breadthClean.length;
  const breadthScore =
    breadthCount <= 1 ? (breadthCount === 0 ? 1 : 1) :
    breadthCount === 2 ? 2 :
    breadthCount <= 4 ? 3 :
    breadthCount <= 6 ? 4 : 5;

  // ── Score (v2): axis = 0.3 * Change Readiness + 0.7 * AI Engagement
  const q = (i) => responses[`q${i}`];
  const round1 = (x) => Math.round(x * 10) / 10;
  const normReadiness = (raw) => ((raw - 2) / 8) * 8 + 1;          // raw 2-10 → 1-9
  const normAI3 = (raw) => ((raw - 3) / 12) * 8 + 1;               // raw 3-15 → 1-9
  const normAI4 = (raw) => ((raw - 4) / 16) * 8 + 1;               // raw 4-20 → 1-9

  const tdReadinessRaw = q(1) + q(2);
  const tdAIRaw = q(3) + q(4) + q(5);
  const buReadinessRaw = q(6) + q(7);
  const buAIRaw = q(8) + q(9) + q(10) + breadthScore;

  const tdReadiness = round1(normReadiness(tdReadinessRaw));
  const tdAI = round1(normAI3(tdAIRaw));
  const buReadiness = round1(normReadiness(buReadinessRaw));
  const buAI = round1(normAI4(buAIRaw));

  const topDown = round1(0.3 * normReadiness(tdReadinessRaw) + 0.7 * normAI3(tdAIRaw));
  const bottomUp = round1(0.3 * normReadiness(buReadinessRaw) + 0.7 * normAI4(buAIRaw));

  const quadrant =
    topDown < 5.0 && bottomUp < 5.0 ? 'Unbroken Ground' :
    topDown >= 5.0 && bottomUp < 5.0 ? 'Strategy Trap' :
    topDown < 5.0 && bottomUp >= 5.0 ? 'Wild Garden' :
    'Thriving Garden';

  // Compose email body
  const questionLabels = [
    'Q1. Communication of change (readiness)',
    'Q2. Skill-building support (readiness)',
    'Q3. AI direction (AI)',
    'Q4. Commitment about AI and roles (AI)',
    'Q5. Guardrail fit (AI)',
    'Q6. Knowledge and context capture (readiness)',
    'Q7. Discovery sharing (readiness)',
    'Q8. Hands-on AI use (AI)',
    'Q9. AI output review (AI)',
    'Q10. Building with AI (AI)',
  ];

  const rows = questionLabels
    .map((label, idx) => {
      const v = responses[`q${idx + 1}`];
      return `<tr><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:14px;color:#444;">${esc(label)}</td><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:monospace;font-size:14px;color:#1E3538;text-align:center;font-weight:600;">${v}</td></tr>`;
    })
    .join('');

  const breadthRow = `<tr><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:14px;color:#444;">Q11. Breadth of AI use (AI)<br><span style="font-size:12px;color:#888;">${breadthClean.map(esc).join(' · ')}</span></td><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:monospace;font-size:14px;color:#1E3538;text-align:center;font-weight:600;">${breadthScore}<br><span style="font-size:11px;color:#888;">(${breadthCount} cat.)</span></td></tr>`;

  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1E3538;">
  <div style="border-bottom:3px solid #B4602C;padding-bottom:12px;margin-bottom:20px;">
    <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;">New Growth Map response (survey v2)</div>
    <h1 style="font-family:Georgia,serif;font-size:24px;margin:6px 0 0;color:#1E3538;">${esc(respondent.organization)}</h1>
  </div>

  <table style="width:100%;border-collapse:collapse;margin-bottom:24px;">
    <tr><td style="padding:4px 0;font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;color:#888;">Name</td><td style="padding:4px 0;font-family:sans-serif;font-size:15px;color:#1E3538;">${esc(respondent.name)}</td></tr>
    <tr><td style="padding:4px 0;font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;color:#888;">Email</td><td style="padding:4px 0;font-family:sans-serif;font-size:15px;color:#1E3538;"><a href="mailto:${esc(respondent.email)}" style="color:#B4602C;">${esc(respondent.email)}</a></td></tr>
    <tr><td style="padding:4px 0;font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;color:#888;">Role</td><td style="padding:4px 0;font-family:sans-serif;font-size:15px;color:#1E3538;">${esc(respondent.role)}</td></tr>
    <tr><td style="padding:4px 0;font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;color:#888;">Submitted</td><td style="padding:4px 0;font-family:sans-serif;font-size:15px;color:#1E3538;">${esc(submittedAt || new Date().toISOString())}</td></tr>
  </table>

  <div style="background:#F0EBE1;border-radius:10px;padding:16px 20px;margin-bottom:24px;">
    <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin-bottom:8px;">Scoring (v2: 0.3 readiness + 0.7 AI)</div>
    <table style="width:100%;font-family:sans-serif;font-size:14px;">
      <tr><td style="padding:3px 0;color:#4a5a5d;">Top-Down (leadership enablement)</td><td style="padding:3px 0;font-family:monospace;font-weight:600;color:#1E3538;text-align:right;">${topDown} / 9.0</td></tr>
      <tr><td style="padding:2px 0 2px 14px;color:#7a8a8d;font-size:13px;">Change Readiness (Q1-Q2)</td><td style="padding:2px 0;font-family:monospace;color:#4a5a5d;text-align:right;font-size:13px;">${tdReadiness} / 9.0 (raw ${tdReadinessRaw})</td></tr>
      <tr><td style="padding:2px 0 6px 14px;color:#7a8a8d;font-size:13px;">AI Engagement (Q3-Q5)</td><td style="padding:2px 0 6px;font-family:monospace;color:#4a5a5d;text-align:right;font-size:13px;">${tdAI} / 9.0 (raw ${tdAIRaw})</td></tr>
      <tr><td style="padding:3px 0;color:#4a5a5d;">Bottom-Up (frontline capability)</td><td style="padding:3px 0;font-family:monospace;font-weight:600;color:#1E3538;text-align:right;">${bottomUp} / 9.0</td></tr>
      <tr><td style="padding:2px 0 2px 14px;color:#7a8a8d;font-size:13px;">Change Readiness (Q6-Q7)</td><td style="padding:2px 0;font-family:monospace;color:#4a5a5d;text-align:right;font-size:13px;">${buReadiness} / 9.0 (raw ${buReadinessRaw})</td></tr>
      <tr><td style="padding:2px 0 6px 14px;color:#7a8a8d;font-size:13px;">AI Engagement (Q8-Q10 + breadth)</td><td style="padding:2px 0 6px;font-family:monospace;color:#4a5a5d;text-align:right;font-size:13px;">${buAI} / 9.0 (raw ${buAIRaw})</td></tr>
      <tr><td style="padding:8px 0 3px;color:#4a5a5d;border-top:1px solid rgba(30,53,56,0.15);">Quadrant</td><td style="padding:8px 0 3px;font-family:Georgia,serif;font-weight:700;font-size:16px;color:#B4602C;text-align:right;border-top:1px solid rgba(30,53,56,0.15);">${quadrant}</td></tr>
    </table>
  </div>

  <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin-bottom:8px;">Answers</div>
  <table style="width:100%;border-collapse:collapse;border:1px solid #eee;">
    ${rows}
    ${breadthRow}
  </table>
  ${buildProfileSection(profile)}
</div>
  `.trim();

  // Send via Resend
  const to = env.NOTIFY_EMAIL || 'hunter@nelvo.ca';
  const from = env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>';

  if (!env.RESEND_API_KEY) {
    return jsonError('Server not configured: missing RESEND_API_KEY', 500);
  }

  // Only set reply_to when the respondent email looks like a routable address.
  // A malformed reply_to makes Resend reject the entire send, which must never
  // kill the submission (the respondent's typed email still appears in the body).
  const emailBody = {
    from,
    to,
    subject: `Growth Map response: ${respondent.organization} (${respondent.name})`,
    html,
  };
  const replyTo = String(respondent.email || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(replyTo)) {
    emailBody.reply_to = replyTo;
  }

  try {
    const send = () => fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(emailBody),
    });

    let resendResp = await send();
    if (!resendResp.ok && emailBody.reply_to) {
      // Belt and suspenders: if Resend still balks at the reply_to, drop it and retry once.
      console.error('Resend rejected with reply_to, retrying without:', await resendResp.text());
      delete emailBody.reply_to;
      resendResp = await send();
    }

    if (!resendResp.ok) {
      const detail = await resendResp.text();
      console.error('Resend error:', detail);
      return jsonError('Email send failed', 502);
    }
  } catch (err) {
    console.error('Network error calling Resend:', err);
    return jsonError('Network error', 502);
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────────────────────────────────
// Feedback submission handler (ANONYMOUS)
//
// Receives NO identifying information. This is a deliberately
// separate request from the testimonial so the two cannot be
// correlated. Do not add name/email handling here.
// ─────────────────────────────────────────────────────────

async function handleFeedbackSubmit(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    return jsonError('Invalid JSON payload', 400);
  }

  const { session, ratings, responses, submittedDate } = payload || {};
  if (!ratings || !responses) {
    return jsonError('Missing required fields', 400);
  }

  // Date only, no time. Anonymous feedback is never timestamped to the minute,
  // so a response cannot be ordered against a named testimonial.
  const dateOnly = (typeof submittedDate === 'string' && submittedDate.trim())
    ? submittedDate.trim().slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  // Validate the six ratings (integers 1-5)
  const ratingKeys = ['value', 'recommend', 'understandingBefore', 'understandingAfter', 'clarityNextStep', 'mindsetShift'];
  for (const k of ratingKeys) {
    const v = ratings[k];
    if (!Number.isInteger(v) || v < 1 || v > 5) {
      return jsonError(`Invalid rating: ${k}`, 400);
    }
  }

  // Takeaway is required free text
  if (!responses.takeaway || typeof responses.takeaway !== 'string') {
    return jsonError('Missing takeaway', 400);
  }

  const delta = ratings.understandingAfter - ratings.understandingBefore;
  const deltaStr = (delta > 0 ? '+' : '') + delta;
  const sessionLabel = (typeof session === 'string' && session.trim()) ? session.trim() : 'Nelvo session';

  const ratingRows = [
    ['Overall value', `${ratings.value} / 5`],
    ['Likelihood to recommend', `${ratings.recommend} / 5`],
    ['Understanding before', `${ratings.understandingBefore} / 5`],
    ['Understanding after', `${ratings.understandingAfter} / 5`],
    ['Understanding shift', `${deltaStr}`],
    ['Clarity on next step', `${ratings.clarityNextStep} / 5`],
    ['Changed how they think about AI', `${ratings.mindsetShift} / 5`],
  ].map(([label, value]) =>
    `<tr><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:14px;color:#444;">${esc(label)}</td><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:monospace;font-size:14px;color:#1E3538;text-align:center;font-weight:600;">${esc(value)}</td></tr>`
  ).join('');

  const blank = '<em style="color:#999;font-style:italic;">(left blank)</em>';
  const textBlocks = [
    ['Most valuable takeaway', responses.takeaway],
    ['Less useful / could be better', responses.improve],
    ['What would make it more valuable / what next', responses.next],
    ['Anything else', responses.anythingElse],
  ].map(([label, value]) => `
    <div style="margin-bottom:14px;">
      <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#888;margin-bottom:6px;">${esc(label)}</div>
      <div style="font-family:Georgia,serif;font-size:14px;color:#1E3538;line-height:1.55;background:#FAF8F5;padding:10px 14px;border-left:3px solid #B4602C;border-radius:4px;white-space:pre-wrap;">${value ? esc(value) : blank}</div>
    </div>
  `).join('');

  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1E3538;">
  <div style="border-bottom:3px solid #B4602C;padding-bottom:12px;margin-bottom:20px;">
    <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;">Anonymous session feedback</div>
    <h1 style="font-family:Georgia,serif;font-size:24px;margin:6px 0 0;color:#1E3538;">${esc(sessionLabel)}</h1>
  </div>

  <div style="background:#F0EBE1;border-radius:8px;padding:10px 16px;margin-bottom:20px;font-family:sans-serif;font-size:13px;color:#4a5a5d;">
    This response is anonymous. No name, email, or submission time was collected. Received ${esc(dateOnly)}.
  </div>

  <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin-bottom:8px;">Ratings</div>
  <table style="width:100%;border-collapse:collapse;border:1px solid #eee;margin-bottom:24px;">
    ${ratingRows}
  </table>

  <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin-bottom:10px;">Written feedback</div>
  ${textBlocks}
</div>
  `.trim();

  const to = env.NOTIFY_EMAIL || 'hunter@nelvo.ca';
  const from = env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>';

  if (!env.RESEND_API_KEY) {
    return jsonError('Server not configured: missing RESEND_API_KEY', 500);
  }

  try {
    // NOTE: no reply_to here, on purpose. The submission is anonymous.
    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to,
        subject: `Session feedback: ${sessionLabel} (anonymous)`,
        html,
      }),
    });

    if (!resendResp.ok) {
      const detail = await resendResp.text();
      console.error('Resend error (feedback):', detail);
      return jsonError('Email send failed', 502);
    }
  } catch (err) {
    console.error('Network error calling Resend (feedback):', err);
    return jsonError('Network error', 502);
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────────────────────────────────
// Testimonial submission handler (NAMED, opt-in)
// ─────────────────────────────────────────────────────────

async function handleTestimonialSubmit(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    return jsonError('Invalid JSON payload', 400);
  }

  const { session, testimonial, attribution, consent, openToReference, submittedAt } = payload || {};
  if (!testimonial || !attribution) {
    return jsonError('Missing required fields', 400);
  }

  // Attribution: name, position, company required
  for (const f of ['name', 'position', 'company']) {
    if (!attribution[f] || typeof attribution[f] !== 'string') {
      return jsonError(`Missing attribution field: ${f}`, 400);
    }
  }

  // At least one testimonial field
  const hasContent = ['summary', 'beforeAfter', 'recommendation']
    .some((k) => testimonial[k] && typeof testimonial[k] === 'string' && testimonial[k].trim());
  if (!hasContent) {
    return jsonError('Testimonial is empty', 400);
  }

  // Consent must be explicitly true
  if (consent !== true) {
    return jsonError('Consent not given', 400);
  }

  const sessionLabel = (typeof session === 'string' && session.trim()) ? session.trim() : 'Nelvo session';
  const email = (attribution.email && typeof attribution.email === 'string') ? attribution.email.trim() : '';
  const blank = '<em style="color:#999;font-style:italic;">(left blank)</em>';

  const attrRows = [
    ['Name', esc(attribution.name)],
    ['Position', esc(attribution.position)],
    ['Company', esc(attribution.company)],
    ['Email', email ? `<a href="mailto:${esc(email)}" style="color:#B4602C;">${esc(email)}</a>` : blank],
    ['Open to being a reference', openToReference ? 'Yes' : 'No'],
    ['Consent to publish', 'Yes, with name, title, and company'],
    ['Submitted', esc(submittedAt || new Date().toISOString())],
  ].map(([label, value]) =>
    `<tr><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.1em;color:#888;vertical-align:top;width:42%;">${esc(label)}</td><td style="padding:6px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:14px;color:#1E3538;">${value}</td></tr>`
  ).join('');

  const textBlocks = [
    ['Summary (website quote)', testimonial.summary],
    ['Before and after', testimonial.beforeAfter],
    ['Would say to others', testimonial.recommendation],
  ].map(([label, value]) => `
    <div style="margin-bottom:14px;">
      <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#888;margin-bottom:6px;">${esc(label)}</div>
      <div style="font-family:Georgia,serif;font-size:15px;color:#1E3538;line-height:1.6;background:#FAF8F5;padding:12px 16px;border-left:3px solid #B4602C;border-radius:4px;white-space:pre-wrap;">${value && value.trim() ? esc(value) : blank}</div>
    </div>
  `).join('');

  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1E3538;">
  <div style="border-bottom:3px solid #B4602C;padding-bottom:12px;margin-bottom:20px;">
    <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;">New testimonial</div>
    <h1 style="font-family:Georgia,serif;font-size:24px;margin:6px 0 0;color:#1E3538;">${esc(attribution.name)}, ${esc(attribution.company)}</h1>
    <div style="font-family:sans-serif;font-size:13px;color:#7a8a8d;margin-top:4px;">${esc(sessionLabel)}</div>
  </div>

  <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin-bottom:10px;">In their words</div>
  ${textBlocks}

  <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin:24px 0 8px;">Attribution and permission</div>
  <table style="width:100%;border-collapse:collapse;border:1px solid #eee;">
    ${attrRows}
  </table>
</div>
  `.trim();

  const to = env.NOTIFY_EMAIL || 'hunter@nelvo.ca';
  const from = env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>';

  if (!env.RESEND_API_KEY) {
    return jsonError('Server not configured: missing RESEND_API_KEY', 500);
  }

  const body = {
    from,
    to,
    subject: `New testimonial: ${attribution.name}, ${attribution.company}`,
    html,
  };
  // Only set reply_to if they shared an email that looks routable.
  // A malformed reply_to makes Resend reject the entire send.
  if (email && /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) {
    body.reply_to = email;
  }

  try {
    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!resendResp.ok) {
      const detail = await resendResp.text();
      console.error('Resend error (testimonial):', detail);
      return jsonError('Email send failed', 502);
    }
  } catch (err) {
    console.error('Network error calling Resend (testimonial):', err);
    return jsonError('Network error', 502);
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────────────────────────────────
// Profile section (P1-P7, not scored — for Growth Map prep)
// ─────────────────────────────────────────────────────────

function buildProfileSection(profile) {
  if (!profile || typeof profile !== 'object') return '';

  const blank = '<em style="color:#999;font-style:italic;">(blank)</em>';

  function fmtSingle(v) {
    if (v === null || v === undefined || v === '') return blank;
    return esc(String(v));
  }

  // P1: tools grid → "ChatGPT (personal + work), Claude (work), ..."
  let toolsDisplay = blank;
  const t = profile.tools;
  if (t && typeof t === 'object') {
    if (t.none) {
      toolsDisplay = "Doesn't use AI tools yet";
    } else {
      const names = {
        chatgpt: 'ChatGPT',
        claude: 'Claude',
        gemini: 'Gemini',
        copilot: 'Microsoft Copilot',
        perplexity: 'Perplexity',
        other: t.otherName ? `Other: ${t.otherName}` : 'Other',
      };
      const parts = [];
      for (const key of Object.keys(names)) {
        const uses = Array.isArray(t[key]) ? t[key] : [];
        if (uses.length > 0) {
          parts.push(`${names[key]} (${uses.join(' + ').toLowerCase()})`);
        }
      }
      if (parts.length > 0) toolsDisplay = esc(parts.join(', '));
    }
  }

  let paidDisplay = fmtSingle(profile.paid);
  if (profile.paidWhich) paidDisplay += ` <span style="color:#888;">(${esc(profile.paidWhich)})</span>`;

  const comfortDisplay = (Number.isInteger(profile.comfort) && profile.comfort >= 1 && profile.comfort <= 5)
    ? `${profile.comfort} / 5`
    : blank;

  const shortRows = [
    ['P1. AI tools used, and where', toolsDisplay],
    ['P2. Frequency of AI use (work + personal)', fmtSingle(profile.frequency)],
    ['P3. Self-rated comfort with AI', comfortDisplay],
    ['P4. Pays for AI subscription', paidDisplay],
  ];

  const shortRowsHtml = shortRows.map(([label, value]) =>
    `<tr><td style="padding:8px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:13px;color:#444;vertical-align:top;width:42%;">${esc(label)}</td><td style="padding:8px 12px;border-bottom:1px solid #eee;font-family:sans-serif;font-size:13px;color:#1E3538;">${value}</td></tr>`
  ).join('');

  const freeText = [
    ['P5. A task AI worked well for', profile.taskWorked],
    ['P6. A task they wish AI could help with', profile.taskWish],
    ['P7. Concerns or hesitations about AI at work', profile.concern],
  ];

  const longBlocksHtml = freeText.map(([label, value]) => `
    <div style="margin-bottom:14px;">
      <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#888;margin-bottom:6px;">${esc(label)}</div>
      <div style="font-family:Georgia,serif;font-size:14px;color:#1E3538;line-height:1.55;background:#FAF8F5;padding:10px 14px;border-left:3px solid #B4602C;border-radius:4px;white-space:pre-wrap;">${value ? esc(value) : blank}</div>
    </div>
  `).join('');

  return `
    <div style="font-family:monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.14em;color:#B4602C;margin:28px 0 10px;">Profile responses</div>
    <table style="width:100%;border-collapse:collapse;border:1px solid #eee;margin-bottom:20px;">
      ${shortRowsHtml}
    </table>
    ${longBlocksHtml}
  `;
}

// ─────────────────────────────────────────────────────────
// Availability submission handler (named, Doodle-style poll)
//
// The page (availability.html) carries its own list of windows, so
// the handler takes the labels from the payload and escapes them.
// Answers are 'yes' | 'maybe' | 'no' per window.
// ─────────────────────────────────────────────────────────

async function handleAvailabilitySubmit(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch (err) {
    return jsonError('Invalid JSON payload', 400);
  }

  const { event, respondent, windows, knowledge, useCases, note, timezone, submittedAt } = payload || {};
  if (!respondent || typeof respondent.name !== 'string' || !respondent.name.trim()) {
    return jsonError('Missing respondent name', 400);
  }
  if (!Array.isArray(windows) || windows.length === 0 || windows.length > 40) {
    return jsonError('Invalid windows', 400);
  }
  const ANSWERS = { yes: 'Works', maybe: 'If need be', no: "Can't" };
  for (const w of windows) {
    if (!w || typeof w.label !== 'string' || !(w.answer in ANSWERS)) {
      return jsonError('Invalid window answer', 400);
    }
  }

  const name = respondent.name.trim().slice(0, 120);
  const email = String(respondent.email || '').trim().slice(0, 200);
  const noteText = String(note || '').trim().slice(0, 4000);
  const knowledgeText = String(knowledge || '').trim().slice(0, 4000);
  const useCaseList = (Array.isArray(useCases) ? useCases : [])
    .map(u => String(u || '').trim().slice(0, 1000))
    .filter(Boolean)
    .slice(0, 5);
  const yes = windows.filter(w => w.answer === 'yes').length;
  const maybe = windows.filter(w => w.answer === 'maybe').length;

  const colour = { yes: '#2F6B55', maybe: '#B4602C', no: '#7a8a8d' };
  const rows = windows.map(w => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #DFD9CD;">${esc(w.label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #DFD9CD;color:${colour[w.answer]};font-weight:${w.answer === 'no' ? 400 : 600};">${ANSWERS[w.answer]}</td>
      </tr>`).join('');

  const html = `
<div style="font-family:Helvetica,Arial,sans-serif;color:#1E3538;max-width:640px;">
  <p style="font-size:12px;letter-spacing:.15em;text-transform:uppercase;color:#B4602C;margin:0 0 4px;">Availability response</p>
  <h2 style="margin:0 0 4px;">${esc(name)}</h2>
  <p style="margin:0 0 16px;color:#46565a;">${email ? esc(email) + ' · ' : ''}${esc(String(event || 'Event'))}</p>
  <p style="margin:0 0 12px;"><strong>${yes}</strong> works · <strong>${maybe}</strong> if need be · ${windows.length - yes - maybe} can't</p>
  <table style="border-collapse:collapse;width:100%;font-size:14px;">${rows}
  </table>
  ${knowledgeText ? `<p style="margin:20px 0 4px;font-weight:600;">What they want to learn</p><p style="margin:0;white-space:pre-wrap;">${esc(knowledgeText)}</p>` : ''}
  ${useCaseList.length ? `<p style="margin:20px 0 4px;font-weight:600;">Use cases</p><ol style="margin:0;padding-left:20px;">${useCaseList.map(u => `<li>${esc(u)}</li>`).join('')}</ol>` : ''}
  ${noteText ? `<p style="margin:20px 0 4px;font-weight:600;">Anything else</p><p style="margin:0;white-space:pre-wrap;">${esc(noteText)}</p>` : ''}
  <p style="margin:24px 0 0;font-size:12px;color:#7a8a8d;">Respondent time zone: ${esc(String(timezone || 'unknown'))} · submitted ${esc(String(submittedAt || new Date().toISOString()))}</p>
</div>
  `.trim();

  if (!env.RESEND_API_KEY) {
    return jsonError('Server not configured: missing RESEND_API_KEY', 500);
  }

  const emailBody = {
    from: env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>',
    to: env.NOTIFY_EMAIL || 'hunter@nelvo.ca',
    subject: `Availability: ${name} (${yes} works, ${maybe} maybe)`,
    html,
  };
  if (/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(email)) {
    emailBody.reply_to = email;
  }

  try {
    const send = () => fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(emailBody),
    });

    let resendResp = await send();
    if (!resendResp.ok && emailBody.reply_to) {
      console.error('Resend rejected with reply_to, retrying without:', await resendResp.text());
      delete emailBody.reply_to;
      resendResp = await send();
    }
    if (!resendResp.ok) {
      console.error('Resend error:', await resendResp.text());
      return jsonError('Email send failed', 502);
    }
  } catch (err) {
    console.error('Network error calling Resend:', err);
    return jsonError('Network error', 502);
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────
// AI Night feedback handler (ANONYMOUS)
// No name, no email, no reply_to, and date only with no clock time.
// ─────────────────────────────────────────────────────────

async function handleAiNightFeedbackSubmit(request, env) {
  let p;
  try {
    p = await request.json();
  } catch (err) {
    return jsonError('Invalid JSON payload', 400);
  }
  p = p || {};

  const rating = (v) => Number.isInteger(v) && v >= 1 && v <= 5;
  if (!['Live', 'Recording'].includes(p.seen)) return jsonError('Invalid: seen', 400);
  if (!['Too slow', 'About right', 'Too fast'].includes(p.pace)) return jsonError('Invalid: pace', 400);
  if (!rating(p.value)) return jsonError('Invalid: value', 400);
  if (!rating(p.clarity)) return jsonError('Invalid: clarity', 400);

  // Caps keep a stray or abusive submission from producing a giant email.
  const text = (v) => (typeof v === 'string' ? v.trim().slice(0, 4000) : '');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 30).map((x) => x.slice(0, 80)) : []);
  const dateOnly = (typeof p.submittedDate === 'string' && p.submittedDate.trim())
    ? p.submittedDate.trim().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const c = p.comments || {};
  const session = text(p.session).slice(0, 120) || 'AI Night';
  // Optional name (Nov 9, 2026): blank stays anonymous. Control characters out, so it is safe in a subject line.
  const name = text(p.name).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);

  const label = (s) => `<div style="font-family:monospace;font-size:12px;text-transform:uppercase;letter-spacing:0.12em;color:#9A5125;margin:18px 0 6px;">${esc(s)}</div>`;
  const note = (v) => {
    const t = text(v);
    return t ? `<div style="font-family:Georgia,serif;font-size:14px;color:#1E3538;line-height:1.55;background:#FAF8F5;padding:10px 14px;border-left:3px solid #B4602C;margin-top:6px;white-space:pre-wrap;">${esc(t)}</div>` : '';
  };
  const answer = (v) => `<div style="font-size:15px;color:#1E3538;">${esc(v)}</div>`;
  const ticks = (v) => {
    const items = list(v);
    return items.length
      ? `<ul style="margin:0;padding-left:20px;font-size:15px;color:#1E3538;line-height:1.5;">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
      : '<em style="color:#46565A;">(none ticked)</em>';
  };
  const next = text(p.next);

  const html = `
<div style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:600px;margin:0 auto;padding:24px;color:#1E3538;">
  <div style="border-bottom:3px solid #B4602C;padding-bottom:12px;margin-bottom:16px;">
    <div style="font-family:monospace;font-size:12px;text-transform:uppercase;letter-spacing:0.14em;color:#9A5125;">${name ? 'Feedback with a name' : 'Anonymous feedback'}</div>
    <h1 style="font-family:Georgia,serif;font-size:24px;margin:6px 0 0;">${esc(session)}</h1>
  </div>
  <div style="background:#F0EBE1;border-radius:8px;padding:10px 16px;font-size:13px;color:#46565A;">${name ? `Name given: <strong style="color:#1E3538;">${esc(name)}</strong>. No email or submission time was collected.` : 'No name, email or submission time was collected.'} Received ${esc(dateOnly)}.</div>
  ${label('How they saw it')}${answer(p.seen === 'Live' ? 'Live' : 'The recording')}${note(c.seen)}
  ${label('Overall value')}${answer(`${p.value} / 5`)}${note(c.value)}
  ${label('Pace')}${answer(p.pace)}${note(c.pace)}
  ${label('Clarity on next step')}${answer(`${p.clarity} / 5`)}${note(c.clarity)}
  ${label('Most useful')}${ticks(p.useful)}${note(c.useful)}
  ${label('Lost them or did not help')}${ticks(p.missed)}${note(c.missed)}
  ${label('Needed before trusting it')}${ticks(p.trust)}${note(c.trust)}
  ${label('Next session')}${answer(next || '(skipped)')}${note(c.next)}
</div>
  `.trim();

  const to = env.NOTIFY_EMAIL || 'hunter@nelvo.ca';
  const from = env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>';

  if (!env.RESEND_API_KEY) {
    return jsonError('Server not configured: missing RESEND_API_KEY', 500);
  }

  try {
    // NOTE: no reply_to here, on purpose. The submission is anonymous.
    const resendResp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to,
        subject: `AI Night feedback: ${p.value}/5 (${name ? `from ${name}` : 'anonymous'})`,
        html,
      }),
    });

    if (!resendResp.ok) {
      const detail = await resendResp.text();
      console.error('Resend error (AI Night feedback):', detail);
      return jsonError('Email send failed', 502);
    }
  } catch (err) {
    console.error('Network error calling Resend (AI Night feedback):', err);
    return jsonError('Network error', 502);
  }

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─────────────────────────────────────────────────────────
// Work Brain download (Dec 8, 2026)
// The pack's GitHub repo stays private until launch, so the site hands out the newest
// release's work-brain.zip (pre-releases included) through a read-only token. Publishing
// a release on GitHub is all it takes to change what people download.
// Nothing fails silently: a failed download shows a plain page and emails NOTIFY_EMAIL,
// at most once an hour per Cloudflare location.
// ─────────────────────────────────────────────────────────
const WB_REPO = 'Nelvo-Hunter/work-brain';

async function handleWorkBrainDownload(request, env, ctx) {
  const fail = (why) => {
    console.error('Work Brain download failed:', why);
    ctx.waitUntil(alertWorkBrainDownload(env, why));
    return new Response(WB_UNAVAILABLE, {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '3600' },
    });
  };
  if (!env.WORK_BRAIN_TOKEN) return fail('WORK_BRAIN_TOKEN is not set in Cloudflare');
  const gh = {
    Authorization: `Bearer ${env.WORK_BRAIN_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'nelvo-site',
  };
  try {
    const list = await fetch(`https://api.github.com/repos/${WB_REPO}/releases?per_page=20`, { headers: gh });
    if (!list.ok) {
      return fail(`GitHub release list answered ${list.status}` +
        (list.status === 401 ? ' (the token has expired or was revoked)' : list.status === 404 ? ' (the token cannot see the repo)' : ''));
    }
    const releases = (await list.json())
      .filter((r) => !r.draft && (r.assets || []).some((a) => a.name === 'work-brain.zip'))
      .sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
    if (!releases.length) return fail('no published release carries work-brain.zip');
    const rel = releases[0];
    const asset = rel.assets.find((a) => a.name === 'work-brain.zip');
    // GitHub answers with a redirect to a signed file address; follow it without the token.
    const hop = await fetch(asset.url, { headers: { ...gh, Accept: 'application/octet-stream' }, redirect: 'manual' });
    const file = hop.status >= 300 && hop.status < 400 && hop.headers.get('Location')
      ? await fetch(hop.headers.get('Location'))
      : hop;
    if (!file.ok) return fail(`the zip of ${rel.tag_name} answered ${file.status}`);
    const headers = {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="work-brain.zip"',
      'Cache-Control': 'no-store',
      'X-Work-Brain-Version': rel.tag_name,
    };
    const size = file.headers.get('Content-Length');
    if (size) headers['Content-Length'] = size;
    return new Response(request.method === 'HEAD' ? null : file.body, { headers });
  } catch (err) {
    return fail(`network error: ${err && err.message ? err.message : err}`);
  }
}

async function alertWorkBrainDownload(env, why) {
  try {
    const cache = caches.default;
    const mark = new Request('https://nelvo.ca/__alerts/work-brain-download');
    if (await cache.match(mark)) return;
    await cache.put(mark, new Response('sent', { headers: { 'Cache-Control': 'max-age=3600' } }));
    if (!env.RESEND_API_KEY) return;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'Nelvo Forms <forms@nelvo.ca>',
        to: env.NOTIFY_EMAIL || 'hunter@nelvo.ca',
        subject: 'Work Brain download failed on nelvo.ca',
        html: `<p>Someone tried to download Work Brain from nelvo.ca/work-brain and got the "not available" page.</p>` +
          `<p><strong>Why:</strong> ${escapeWbHtml(why)}</p>` +
          `<p>The usual fix is a new read-only GitHub token in Cloudflare (WORK_BRAIN_TOKEN); the steps are in internal-ops/website-infrastructure.md. ` +
          `You will get at most one of these an hour.</p>`,
      }),
    });
    if (!r.ok) console.error('Resend error (Work Brain download alert):', await r.text());
  } catch (err) {
    console.error('Work Brain download alert failed:', err);
  }
}

function escapeWbHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

const WB_UNAVAILABLE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Work Brain &#183; Nelvo</title>
<style>body{margin:0;background:#FAF8F5;color:#1E3538;font:19px/1.65 Outfit,system-ui,sans-serif;display:grid;place-items:center;min-height:100vh}
main{max-width:34rem;padding:2rem}h1{font:700 2rem/1.15 "Libre Baskerville",Georgia,serif;margin:0 0 1rem}p{color:#2A474B;margin:0 0 1rem}
a{color:#9A5125}</style></head>
<body><main><h1>The download is not available right now</h1>
<p>Hunter has been told and will have it back soon. Try again later, or email <a href="mailto:hunter@nelvo.ca">hunter@nelvo.ca</a> for a copy.</p>
<p><a href="/work-brain">Back to the Work Brain guide</a></p></main></body></html>
`;
