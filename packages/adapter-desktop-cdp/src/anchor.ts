import type { DesktopCdpHostSpec } from "./types.js";

/** Resolve the same mount point in the renderer, runner and read-only health checks. */
export function buildDesktopAnchorExpression(spec: DesktopCdpHostSpec): string {
  const labels = spec.anchorTexts || [spec.anchorText];
  const label = spec.mount === "cursor"
    ? "node.querySelector('.ui-sidebar-menu-button-label') || node.querySelector('.agent-sidebar-cell-text')"
    : "node.querySelector('span.font-medium')";
  const fallback = spec.mount === "doubao" && spec.footerAnchorSelector
    ? `if (!node) {
        const buttons = Array.from(document.querySelectorAll(${JSON.stringify(spec.footerAnchorSelector)})).filter(button => {
          if (button.matches(':disabled') || button.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]')) return false;
          const rect = button.getBoundingClientRect();
          if (!rect.width || !rect.height || getComputedStyle(button).visibility !== 'visible') return false;
          return !button.checkVisibility || button.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
        });
        if (buttons.length === 1) return {node: buttons[0], footer: true, matches: true};
      }`
    : "";
  return `(() => {
    const node = document.querySelector(${JSON.stringify(spec.anchorSelector)});
    ${fallback}
    if (!node) return {node: null, matches: false};
    if (${Boolean(spec.settings)}) return {node, matches: true};
    const label = ${label};
    return {node, matches: !!label && ${JSON.stringify(labels)}.includes(label.textContent.trim())};
  })()`;
}
