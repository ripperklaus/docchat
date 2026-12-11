import PDFDocument from "pdfkit";

/** Builds a multi-page PDF with a running header/footer, prose and a real (positioned) table. */
export function makeTablePdf(): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: "A4", margin: 50, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    doc.fontSize(20).text("Acme Pricing Policy", { align: "left" });
    doc.moveDown();
    doc
      .fontSize(11)
      .text(
        "This policy sets the subscription prices for all Acme plans. Prices are billed monthly and exclude VAT. " +
          "Customers on annual contracts receive a discount of fifteen percent on the listed monthly price.",
      );
    doc.addPage();
    doc.fontSize(16).text("Plan prices");
    doc.moveDown(0.5);
    const cols = [50, 200, 330, 450];
    const rows = [
      ["Plan", "Monthly price", "Seats", "Support"],
      ["Starter", "$19", "3", "Email"],
      ["Growth", "$79", "15", "Chat"],
      ["Enterprise", "$349", "Unlimited", "Dedicated manager"],
    ];
    let y = doc.y + 10;
    doc.fontSize(11);
    for (const row of rows) {
      row.forEach((cell, i) => doc.text(cell, cols[i], y, { lineBreak: false }));
      y += 20;
    }
    doc.text("", 50, y + 20);
    doc.text("Refunds are available within 30 days of the first payment.", 50, y + 30);
    doc.addPage();
    doc.fontSize(11).text("Cancellation requires written notice of 60 days before renewal.");
    doc.addPage();
    doc.fontSize(11).text("All disputes are governed by the laws of Karnataka, India.");

    // Running header/footer on every page.
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.fontSize(8).text("ACME CONFIDENTIAL", 50, 20, { lineBreak: false });
      doc.fontSize(8).text(`Page ${i + 1} of ${range.count}`, 50, 800, { lineBreak: false });
    }
    doc.end();
  });
}

export function makeScannedLikePdf(): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: "A4" });
    const chunks: Buffer[] = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.rect(50, 50, 300, 300).fill("#888"); // an "image", no text
    doc.end();
  });
}
