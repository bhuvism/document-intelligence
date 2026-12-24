// Writes a made-up three-page bundle (no real patient data) to samples/.
import { mkdirSync, writeFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const pages = [
  ['ACME HEALTH TPA', '', 'CASHLESS APPROVAL LETTER', 'Claim number: CLM-TEST-1001', 'Date of approval: 12 March 2026',
   'To: City Test Hospital', '', 'We hereby authorise and sanction an amount of Rs. 45,000', 'towards the treatment of patient Test Person.'],
  ['CITY TEST HOSPITAL', '', 'DISCHARGE SUMMARY', 'Patient name: Test Person', 'Date of admission: 1 March 2026',
   'Date of discharge: 5 March 2026', 'Primary diagnosis: Acute appendicitis', '', 'Course in hospital: Laparoscopic appendectomy performed.'],
  ['Discharge summary (continued)', '', 'Condition at discharge: stable.', 'Advice: review after one week.',
   'Medication: as prescribed.', '', 'Signature of treating doctor'],
];

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (const lines of pages) {
  const page = doc.addPage([595, 842]);
  lines.forEach((text, i) => page.drawText(text, { x: 60, y: 770 - i * 28, size: 15, font }));
}
mkdirSync('samples', { recursive: true });
writeFileSync('samples/synthetic-bundle.pdf', await doc.save());
