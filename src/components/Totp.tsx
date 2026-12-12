import { useEffect, useMemo, useState } from "react";
import { Copy } from "lucide-react";
import { generateTotp, parseTotp } from "../lib/totp";
import { useVault } from "../lib/store";
import { IconButton } from "./kit";
import { cn } from "../lib/format";
import { t } from "@/i18n";

export function TotpRow({ secret }: { secret: string }) {
  const { copy } = useVault();
  const cfg = useMemo(() => parseTotp(secret), [secret]);
  const [code, setCode] = useState("");
  const [remaining, setRemaining] = useState(0);

  useEffect(() => {
    if (!cfg) return;
    let alive = true;
    const tick = async () => {
      const now = Date.now();
      const c = await generateTotp(cfg, now);
      if (!alive) return;
      setCode(c);
      setRemaining(cfg.period - (Math.floor(now / 1000) % cfg.period));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [cfg]);

  if (!cfg) {
    return (
      <div className="px-5 py-3 border-b border-line last:border-b-0">
        <div className="text-[12.5px] font-medium text-fg-2/80">{t("ui.verificationCode")}</div>
        <div className="text-sm text-red-600 mt-0.5">{t("totp.invalid")}</div>
      </div>
    );
  }

  const half = Math.ceil(code.length / 2);
  const pct = remaining / cfg.period;
  const urgent = remaining <= 5;
  return (
    <div className="flex items-center gap-3 px-5 py-3 border-b border-line last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium text-fg-2/80">{t("ui.verificationCode")}</div>
        <div className="flex items-center gap-4 mt-1">
          <span className={cn("text-[26px] leading-8 font-bold tabular-nums tracking-[0.06em] selectable", urgent ? "text-red-600" : "text-link")}>
            {code.slice(0, half)}
            <span className="inline-block w-4" />
            {code.slice(half)}
          </span>
          <span className="flex items-center gap-1.5 text-[13px] font-medium text-fg-2 tabular-nums">
            <svg viewBox="0 0 20 20" className="w-[18px] h-[18px] -rotate-90">
              <circle cx="10" cy="10" r="8" fill="none" stroke="var(--line)" strokeWidth="2.2" />
              <circle
                cx="10"
                cy="10"
                r="8"
                fill="none"
                stroke={urgent ? "var(--color-red-500)" : "var(--brand)"}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeDasharray={`${pct * 50.27} 50.27`}
                className="transition-[stroke-dasharray] duration-1000 ease-linear"
              />
            </svg>
            {remaining}s
          </span>
        </div>
      </div>
      <IconButton icon={Copy} label={t("common.copy")} onClick={() => copy(code, t("totp.copyLabel"))} />
    </div>
  );
}
