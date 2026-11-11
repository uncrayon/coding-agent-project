import type { LoginProvider } from "@alethio/protocol";
import { safeHref } from "../format.ts";
import { label, manageUrl } from "../logins.ts";

/** Where the person manages a plan login's usage: an https link in another tab, or plain text if the policy's URL is not https. */
export function ManageLink({ provider }: { provider: LoginProvider }) {
  const href = safeHref(manageUrl(provider));
  return (
    <a class="manage" data-testid="manage-link" {...(href ? { href } : {})} target="_blank" rel="noopener noreferrer">
      {label(provider, "manage")}
    </a>
  );
}
