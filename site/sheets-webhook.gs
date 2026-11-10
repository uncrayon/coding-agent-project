// Google Apps Script: receives each alpha sign-up from alethio.pages.dev and writes it to this spreadsheet.
// D1 stays the source of truth; this sheet is a copy for reading. A sign-up that changes its answers updates its row.
//
// Setup (about 2 minutes):
//  1. Create a Google Sheet. Extensions > Apps Script. Paste this file. Save.
//  2. Project Settings > Script properties > Add: SECRET = a long random string.
//  3. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. Deploy, authorize, copy the URL.
//  4. Give the URL and the secret to the Pages project as variables SHEETS_WEBHOOK_URL and SHEETS_WEBHOOK_SECRET
//     (Cloudflare dashboard > Workers & Pages > alethio > Settings > Variables and secrets), then redeploy the site.
//
// "Anyone" can reach the URL, so every post must carry the secret; posts without it are ignored.

const HEADERS = ['email', 'role', 'harnesses', 'country', 'source', 'joined_at', 'updated_at'];

function doPost(e) {
  const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  const secret = PropertiesService.getScriptProperties().getProperty('SECRET');
  if (!secret || body.secret !== secret) return out({ ok: false });

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
    if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
    const emails = sheet.getLastRow() > 1 ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().map(r => r[0]) : [];
    const i = emails.indexOf(body.email);
    if (i === -1) {
      sheet.appendRow([body.email, body.role || '', body.harnesses || '', body.country || '', body.source || '', body.at, body.at]);
    } else {
      const row = i + 2;
      if (body.role) sheet.getRange(row, 2).setValue(body.role);
      if (body.harnesses) sheet.getRange(row, 3).setValue(body.harnesses);
      sheet.getRange(row, 7).setValue(body.at);
    }
  } finally {
    lock.releaseLock();
  }
  return out({ ok: true });
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
