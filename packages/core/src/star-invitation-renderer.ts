import { STAR_BROWSER_BINDING, STAR_PROJECT_URL } from "./star-project.js";

type StarBrowserMode = "link" | "binding" | "dsh";

function showStarInvitation(projectUrl: string, mode: StarBrowserMode, binding: string): void {
  if (document.documentElement.hasAttribute("data-beauticode-star-invited")) return;
  document.documentElement.setAttribute("data-beauticode-star-invited", "");

  const host = document.createElement("aside");
  host.id = "beauticode-star-invitation";
  host.setAttribute("aria-label", "支持 beautiCode");
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host {
      all: initial;
      position: fixed;
      inset-inline-end: 24px;
      inset-block-end: 24px;
      z-index: 2147483000;
      box-sizing: border-box;
      inline-size: min(370px, calc(100vw - 48px));
      color: #f6f4ff;
      font: 14px/1.55 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
      color-scheme: dark;
    }
    .invitation {
      position: relative;
      isolation: isolate;
      box-sizing: border-box;
      padding: 20px;
      border: 1px solid transparent;
      border-radius: 17px;
      overflow: hidden;
      background:
        radial-gradient(170px 100px at 28px 12px,#67404d88,transparent 90%) padding-box,
        linear-gradient(152deg,#24243a,#171c2b 64%) padding-box,
        linear-gradient(125deg,#edc961,#745774 39%,#58638d 72%,#a984f0) border-box;
      box-shadow: 0 18px 46px #0c0c19aa, inset 0 1px 0 #fff2;
      animation: invitation-in 550ms cubic-bezier(.2,.82,.2,1) both;
    }
    .invitation::before {
      content: "";
      position: absolute;
      inset: 0;
      z-index: -1;
      pointer-events: none;
      background: linear-gradient(113deg,transparent 37%,#ffe0a236 49%,#a6a1ff20 56%,transparent 65%);
      animation: light-pass 1020ms 100ms ease-out both;
    }
    .light-trail {
      position: fixed;
      inset: 0;
      pointer-events: none;
      background: linear-gradient(112deg,transparent 33%,#be9ff51d 45%,#ffe4ad47 52%,transparent 68%);
      animation: light-pass 1050ms ease-out both;
    }
    .title { display: flex; align-items: center; gap: 13px; font-size: 18px; font-weight: 700; }
    .emblem {
      position: relative;
      flex: 0 0 48px;
      height: 48px;
      display: grid;
      place-items: center;
      border: 1px solid #e9b76291;
      border-radius: 14px;
      color: #ffe19a;
      background: radial-gradient(circle at 35% 15%,#8e6146,#412e3a 72%);
      box-shadow: inset 0 1px 0 #ffdaa376, 0 3px 14px #ffab4a35;
    }
    .emblem::before, .emblem::after {
      position: absolute;
      content: "";
      pointer-events: none;
      inset: 3px;
      border-radius: 50%;
      border: 1px solid #ffcd78;
      animation: star-ring 760ms 160ms ease-out both;
    }
    .emblem::after { inset: 8px; animation-delay: 250ms; border-color: #d1abff; }
    .star {
      font-size: 28px;
      line-height: 1;
      text-shadow: 0 0 14px #ffbf56;
      animation: star-in 600ms 140ms cubic-bezier(.2,.82,.2,1) both;
    }
    .spark {
      position: absolute;
      inset: calc(50% - 2px) auto auto calc(50% - 2px);
      width: 4px;
      height: 4px;
      border-radius: 50%;
      pointer-events: none;
      background: #ffe4a3;
      box-shadow: 0 0 9px #ffbc66;
      animation: spark-out 850ms 200ms ease-out both;
    }
    .spark:nth-of-type(2n) { background: #d4b2ff; animation-delay: 270ms; }
    p { margin: 13px 0 16px; color: #d4d4e6; line-height: 1.65; }
    .actions { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
    a, button {
      display: inline-flex;
      align-items: center;
      box-sizing: border-box;
      min-height: 39px;
      padding: 5px 13px;
      border: 1px solid transparent;
      border-radius: 8px;
      font: inherit;
      cursor: pointer;
      transition: transform 150ms ease, background-color 150ms ease, box-shadow 150ms ease;
    }
    .primary {
      color: #292035;
      background: linear-gradient(115deg,#fff0be,#f6c37b 65%,#ffdda0);
      text-decoration: none;
      font-weight: 700;
      box-shadow: 0 2px 9px #efaa4c44;
    }
    .primary::after { content: "↗"; margin-inline-start: 8px; }
    button { color: #dad9ed; border-color: #666278; background: #27283b; }
    @media (hover: hover) {
      a:hover, button:hover { transform: translateY(-1px); }
      .primary:hover { box-shadow: 0 4px 15px #efaa4c88; }
      button:not(.primary):hover { background: #3b3a52; }
    }
    a:active, button:active { transform: scale(.98); }
    :focus-visible { outline: 2px solid #ffe1a0; outline-offset: 2px; }
    @keyframes invitation-in {
      from { opacity: 0; transform: translateY(16px) scale(.965); }
    }
    @keyframes light-pass {
      from { opacity: 0; transform: translateX(-95%); }
      28% { opacity: 1; }
      to { opacity: 0; transform: translateX(96%); }
    }
    @keyframes star-in {
      from { opacity: 0; transform: scale(.45) rotate(-34deg); }
    }
    @keyframes star-ring {
      from { opacity: .85; transform: scale(.55); }
      to { opacity: 0; transform: scale(2.6); }
    }
    @keyframes spark-out {
      from { opacity: 0; transform: rotate(var(--ray)) translateX(8px) scale(.7); }
      22% { opacity: .96; }
      to { opacity: 0; transform: rotate(var(--ray)) translateX(47px) scale(.25); }
    }
    @media (max-width: 480px) {
      :host { inset-inline-end: 12px; inset-block-end: 12px; inline-size: min(370px,calc(100vw - 24px)); }
      .invitation { padding: 16px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .invitation, .star { animation: none; }
      .invitation::before, .light-trail, .emblem::before, .emblem::after, .spark { display: none; }
      a, button { transition: none; }
      a:hover, button:hover, a:active, button:active { transform: none; }
    }
  `;

  const card = document.createElement("div");
  card.className = "invitation";
  const title = document.createElement("div");
  title.className = "title";
  const emblem = document.createElement("span");
  emblem.className = "emblem";
  emblem.setAttribute("aria-hidden", "true");
  const star = document.createElement("span");
  star.className = "star";
  star.textContent = "★";
  emblem.append(star);
  for (const angle of [-159, -124, -87, -44, -9, 27, 72, 133]) {
    const spark = document.createElement("span");
    spark.className = "spark";
    spark.style.setProperty("--ray", `${angle}deg`);
    emblem.append(spark);
  }
  title.append(emblem, "支持 beautiCode");

  const message = document.createElement("p");
  message.setAttribute("role", "status");
  message.textContent = "如果你喜欢用 beautiCode 换背景，欢迎在 GitHub 给我们一颗 Star。";

  const actions = document.createElement("div");
  actions.className = "actions";
  const native = mode === "binding" || (mode === "dsh" && location.protocol === "dsh-app:");
  const open = document.createElement(native ? "button" : "a");
  open.className = "primary";
  open.textContent = "去 GitHub 加星";
  if (open instanceof HTMLAnchorElement) {
    open.href = projectUrl;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.addEventListener("click", () => host.remove());
  } else {
    open.type = "button";
    const desktopToken = document.currentScript instanceof HTMLScriptElement
      ? document.currentScript.dataset.beauticodeStarOpenToken
      : undefined;
    const bridge = window as unknown as Record<string, unknown> & {
      __beauticodeStarBrowserResult?: (ok: boolean) => void;
      __beauticodeTransport?: { headers(): HeadersInit };
    };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (!open.disabled) return;
      clearTimeout(deadline);
      if (ok) host.remove();
      else if (host.isConnected) {
        message.textContent = "没能打开默认浏览器，请再试一次。";
        open.disabled = false;
      }
    };
    if (mode === "binding") bridge.__beauticodeStarBrowserResult = finish;
    open.addEventListener("click", async (event) => {
      if (!event.isTrusted || open.disabled) return;
      open.disabled = true;
      deadline = setTimeout(() => finish(false), 7_000);
      if (mode === "dsh") {
        try {
          const headers = new Headers(bridge.__beauticodeTransport?.headers() ?? {});
          if (desktopToken) headers.set("X-Beauticode-Star-Open-Token", desktopToken);
          const response = await fetch("/__beauticode/ui/star/open", {
            method: "POST",
            headers,
          });
          finish(response.ok);
        } catch { finish(false); }
        return;
      }
      const openBrowser = bridge[binding];
      try {
        if (typeof openBrowser !== "function") finish(false);
        else openBrowser("");
      } catch { finish(false); }
    });
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "不再提示";

  dismiss.addEventListener("click", () => host.remove());
  shadow.addEventListener("keydown", (event) => {
    if (event instanceof KeyboardEvent && event.key === "Escape") {
      event.stopPropagation();
      host.remove();
    }
  });
  actions.append(open, dismiss);
  card.append(title, message, actions);
  const lightTrail = document.createElement("span");
  lightTrail.className = "light-trail";
  lightTrail.setAttribute("aria-hidden", "true");
  lightTrail.addEventListener("animationend", () => lightTrail.remove(), { once: true });
  shadow.append(style, lightTrail, card);
  document.body.append(host);
}

/** Produces a self-contained expression for a host renderer or a preview page. */
export function buildStarInvitationExpression(mode: StarBrowserMode = "link"): string {
  return `(${showStarInvitation.toString()})(${[STAR_PROJECT_URL, mode, STAR_BROWSER_BINDING].map(value => JSON.stringify(value)).join(",")})`;
}
