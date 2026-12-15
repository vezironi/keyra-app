import { DEFAULT_SERVER, type MailLang } from "./api";

/**
 * Buy Me a Coffee page for voluntary tips (Settings -> Account and Desktop -> version).
 */
export const BUY_ME_A_COFFEE_URL = "https://buymeacoffee.com/vezironidev";

const originOf = (url: string): string | null => {
  try {
    return new URL(url.trim()).origin;
  } catch {
    return null;
  }
};

/**
 * Terms and privacy notice of the hosted server, shown before an email address is sent to it.
 * Null for any other server: its operator is responsible for the data there, not Keyra.
 */
export function legalLinks(server: string, lang: MailLang): { terms: string; privacy: string } | null {
  if (originOf(server) !== originOf(DEFAULT_SERVER)) return null;
  return { terms: `https://keyra.live/${lang}/terms`, privacy: `https://keyra.live/${lang}/account-privacy` };
}
