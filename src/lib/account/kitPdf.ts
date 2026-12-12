import { formatDate, toDateKey } from "../format";
import { t } from "@/i18n";

/**
 * The recovery kit as a one-page A4 PDF: app name, email, the code, date and short
 * instructions in the UI language. The page is drawn on a canvas first, because jsPDF's
 * built-in fonts cannot encode Turkish letters (ş, ğ, ı, İ). Nothing is kept: the bytes go
 * straight to the file the user picked.
 */
export async function recoveryKitPdf(email: string, code: string, at = new Date()): Promise<Uint8Array> {
  const { jsPDF } = await import("jspdf");
  // A4 at 150 dpi.
  const W = 1240;
  const H = 1754;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw "unknown";
  const sans = '"Segoe UI", "Inter Variable", Arial, sans-serif';
  const mono = 'Consolas, "Cascadia Mono", "Courier New", monospace';
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#111111";
  ctx.textBaseline = "top";

  const x = 120;
  let y = 140;
  ctx.font = `700 64px ${sans}`;
  ctx.fillText("Keyra", x, y);
  y += 96;
  ctx.font = `600 40px ${sans}`;
  ctx.fillText(t("onboard.pdf.title"), x, y);
  y += 110;

  const label = (text: string) => {
    ctx.fillStyle = "#666666";
    ctx.font = `600 26px ${sans}`;
    ctx.fillText(text.toLocaleUpperCase(), x, y);
    ctx.fillStyle = "#111111";
    y += 44;
  };
  label(t("onboard.pdf.account"));
  ctx.font = `500 36px ${sans}`;
  ctx.fillText(email, x, y);
  y += 90;

  label(t("onboard.pdf.code"));
  const boxH = 130;
  ctx.strokeStyle = "#111111";
  ctx.lineWidth = 3;
  ctx.strokeRect(x, y, W - 2 * x, boxH);
  ctx.font = `700 46px ${mono}`;
  ctx.textBaseline = "middle";
  ctx.fillText(code, x + 36, y + boxH / 2, W - 2 * x - 72);
  ctx.textBaseline = "top";
  y += boxH + 60;

  label(t("onboard.pdf.date"));
  ctx.font = `500 32px ${sans}`;
  ctx.fillText(formatDate(toDateKey(at)), x, y);
  y += 100;

  ctx.font = `400 30px ${sans}`;
  const maxW = W - 2 * x - 50;
  [t("onboard.pdf.step1"), t("onboard.pdf.step2"), t("onboard.pdf.step3")].forEach((step, i) => {
    ctx.fillText(`${i + 1}.`, x, y);
    for (const line of wrap(ctx, step, maxW)) {
      ctx.fillText(line, x + 50, y);
      y += 44;
    }
    y += 18;
  });

  const doc = new jsPDF({ unit: "mm", format: "a4", compress: true });
  doc.setProperties({ title: t("onboard.pdf.title") });
  doc.addImage(canvas.toDataURL("image/png"), "PNG", 0, 0, 210, 297);
  // Clear the canvas so the code does not linger in a detached bitmap longer than needed.
  ctx.clearRect(0, 0, W, H);
  return new Uint8Array(doc.output("arraybuffer"));
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}
