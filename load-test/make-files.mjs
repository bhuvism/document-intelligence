// Writes the made-up test files to load-test/files: 1, 6, 20 and 60 pages, as clear text and as scans.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const SIZES = [1, 6, 20, 60];
const W = 595;
const H = 842;
const rupees = (n) => `Rs. ${n.toLocaleString('en-IN')}`;
const items = ['Room rent, 4 days', 'Nursing charges', 'Surgeon fee', 'Anaesthetist fee', 'Operation theatre', 'Medicines', 'Consumables', 'Blood tests', 'X-ray chest', 'Physiotherapy'];

/** Six pages that belong together: three short documents and one of two pages, then a consent form. `n` keeps every set different. */
const set = (n) => [
  ['ACME HEALTH TPA', 'CASHLESS APPROVAL LETTER', '', `Claim number: CLM-TEST-${1000 + n}`, 'Date of approval: 12 March 2026', 'To: City Test Hospital', '',
    `We hereby authorise an amount of ${rupees(45_000 + n * 100)} towards the`, 'treatment of patient Test Person.', '', 'Please send the final bill and discharge summary', 'within 15 days of discharge.'],
  ['CITY TEST HOSPITAL', 'DISCHARGE SUMMARY', '', 'Patient name: Test Person', 'Age / Sex: 41 / Female', `Hospital number: T-${5000 + n}`, 'Date of admission: 1 March 2026', 'Date of discharge: 5 March 2026',
    'Primary diagnosis: Acute appendicitis', '', 'Course in hospital:', 'The patient came with pain in the lower right abdomen for two days.', 'Laparoscopic appendectomy was performed under general anaesthesia.', 'Recovery was uneventful and oral feeding started on day two.'],
  ['Discharge summary (continued)', '', 'Condition at discharge: stable.', 'Advice: review after one week in the surgical outpatient department.', 'Diet: normal. Avoid lifting heavy weights for six weeks.', '', 'Medication:',
    'Tab. Paracetamol 500 mg, three times a day for 3 days', 'Tab. Pantoprazole 40 mg, once a day for 5 days', '', 'Signature of treating doctor: Dr. Example'],
  ['CITY TEST HOSPITAL', 'FINAL BILL', '', `Bill number: B-TEST-${700 + n}`, 'Bill date: 5 March 2026', '', 'Item                                   Amount',
    ...items.map((name, i) => `${name}  |  ${rupees(1500 + i * 850 + n)}`), '', `Total: ${rupees(53_250 + n * 10)}`],
  ['TEST PHARMACY', 'TAX INVOICE', '', `Invoice number: PH-${300 + n}`, 'Date: 5 March 2026', '', 'Medicine | Quantity | Amount', 'Paracetamol 500 mg | 9 | Rs. 27', 'Pantoprazole 40 mg | 5 | Rs. 60', 'Gauze pads | 10 | Rs. 150', '', 'Total: Rs. 237', 'Goods once sold are returned within 7 days only.'],
  ['CONSENT FOR SURGERY', '', 'I have been told about the operation, its benefits and its risks,', 'in a language that I understand. I had the chance to ask questions.', 'I agree to the operation and to the anaesthesia.', '', 'I understand that no result can be guaranteed.', '', 'Name: Test Person', 'Date: 1 March 2026', 'Signature: (signed)'],
];
const pagesOf = (count) => Array.from({ length: Math.ceil(count / 6) }, (_, n) => set(n)).flat().slice(0, count)
  .map((lines, i) => [...lines, '', `Sheet ${i + 1}`]);

async function clear(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = doc.addPage([W, H]);
    lines.forEach((text, i) => page.drawText(text, { x: 55, y: 780 - i * 26, size: 13, font }));
  }
  return doc.save();
}

/** Like a page from a copier at 150 dpi: grainy, slightly turned, and only an image. */
async function scan(pages) {
  const doc = await PDFDocument.create();
  const scale = 150 / 72;
  for (const lines of pages) {
    const canvas = createCanvas(Math.round(W * scale), Math.round(H * scale));
    const c = canvas.getContext('2d');
    c.fillStyle = '#f4f2ec';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.rotate(0.008);
    c.fillStyle = '#222';
    c.font = `${13 * scale}px Helvetica, Arial, sans-serif`;
    lines.forEach((text, i) => c.fillText(text, 55 * scale, (62 + i * 26) * scale));
    const image = c.getImageData(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < image.data.length; i += 4) {
      const grain = (Math.random() - 0.5) * 26;
      for (let k = 0; k < 3; k++) image.data[i + k] += grain;
    }
    c.putImageData(image, 0, 0);
    doc.addPage([W, H]).drawImage(await doc.embedJpg(canvas.toBuffer('image/jpeg', 60)), { x: 0, y: 0, width: W, height: H });
  }
  return doc.save();
}

const dir = new URL('files/', import.meta.url);
mkdirSync(dir, { recursive: true });
for (const size of SIZES) {
  for (const [name, make] of Object.entries({ clear, scan })) {
    const bytes = await make(pagesOf(size));
    writeFileSync(new URL(`${name}-${size}.pdf`, dir), bytes);
    console.log(`${name}-${size}.pdf  ${(bytes.length / 1e6).toFixed(1)} MB`);
  }
}
