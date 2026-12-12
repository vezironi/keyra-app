import { useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { clear, readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { Copy, FileDown, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/kit";
import { api, errorMessage, isTauri } from "@/lib/api";
import { recoveryKitPdf } from "@/lib/account/kitPdf";
import { todayKey } from "@/lib/format";
import { t } from "@/i18n";
import { FlowCard, Notice, SubmitButton } from "./common";

/** The clipboard copy of the code is cleared after this long. */
const CLEAR_MS = 60_000;

/**
 * Shows a freshly generated recovery kit code once (groups exactly as the backend formats
 * them), with copy and PDF download. "I saved it" must be ticked to continue. The code lives
 * only in this component's props; it is never stored.
 */
export function RecoveryKit({ email, code, replaced, onContinue }: { email: string; code: string; replaced?: boolean; onContinue: () => void }) {
  const [saved, setSaved] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);

  const copy = async () => {
    try {
      if (isTauri) await writeText(code);
      else await navigator.clipboard.writeText(code);
      toast.success(t("onboard.kit.copied"));
      // Cleared only if it still holds the code: something copied since then is left alone.
      window.setTimeout(async () => {
        try {
          const now = isTauri ? await readText() : await navigator.clipboard.readText();
          if (now !== code) return;
          if (isTauri) await clear();
          else await navigator.clipboard.writeText("");
        } catch {
          /* unreadable clipboard: leave it */
        }
      }, CLEAR_MS);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const downloadPdf = async () => {
    setPdfBusy(true);
    try {
      const fileName = `${t("onboard.pdf.file")}-${todayKey()}.pdf`;
      if (isTauri) {
        const path = await saveDialog({ defaultPath: fileName, filters: [{ name: "PDF", extensions: ["pdf"] }] });
        if (!path) return;
        await api.writePdf(path, await recoveryKitPdf(email, code));
      } else {
        const bytes = await recoveryKitPdf(email, code);
        const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: "application/pdf" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = fileName;
        a.click();
        URL.revokeObjectURL(url);
      }
      toast.success(t("onboard.kit.pdfSaved"));
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setPdfBusy(false);
    }
  };

  return (
    <FlowCard title={t("onboard.kit.title")} description={t("onboard.kit.desc")} onSubmit={() => saved && onContinue()}>
      {replaced && <Notice tone="warn">{t("onboard.kit.newDesc")}</Notice>}
      <div className="rounded-lg border border-line-strong bg-subtle px-3 py-4 text-center font-mono text-[15px] font-semibold tracking-wide text-fg break-all select-all">{code}</div>
      <div className="grid grid-cols-2 gap-2">
        <Button type="button" icon={Copy} onClick={copy}>
          {t("onboard.kit.copy")}
        </Button>
        <Button type="button" icon={FileDown} onClick={downloadPdf} disabled={pdfBusy}>
          {t("onboard.kit.pdf")}
        </Button>
      </div>
      <label className="flex items-start gap-2.5 cursor-pointer select-none">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="mt-0.5 size-4 accent-[var(--color-primary)] cursor-pointer" />
        <span className="flex flex-col">
          <span className="text-sm font-semibold text-fg flex items-center gap-1.5">
            <ShieldCheck size={14} /> {t("onboard.kit.saved")}
          </span>
          <span className="text-xs text-fg-3">{t("onboard.kit.savedDesc")}</span>
        </span>
      </label>
      <SubmitButton busy={false} disabled={!saved}>
        {t("onboard.kit.continue")}
      </SubmitButton>
    </FlowCard>
  );
}
