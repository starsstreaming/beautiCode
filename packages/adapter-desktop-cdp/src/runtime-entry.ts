import { buildDesktopAnchorExpression } from "./anchor.js";
import type { DesktopCdpHostSpec } from "./types.js";

export function entryMount(spec: DesktopCdpHostSpec): string {
  return `var settingsMode=!!CFG.settings;
var mountPoint=${buildDesktopAnchorExpression(spec)};
var anchor=mountPoint.node;
if(!anchor)return 'no-anchor';
if(!mountPoint.matches)return 'anchor-text-mismatch';

function node(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n}
function icon(){var ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg');[['viewBox','0 0 24 24'],['width','20'],['height','20'],['fill','none'],['stroke','currentColor'],['stroke-width','1.8'],['stroke-linecap','round'],['stroke-linejoin','round'],['aria-hidden','true']].forEach(function(a){s.setAttribute(a[0],a[1])});var r=document.createElementNS(ns,'rect');[['x','3'],['y','4'],['width','18'],['height','16'],['rx','2']].forEach(function(a){r.setAttribute(a[0],a[1])});var p=document.createElementNS(ns,'path');p.setAttribute('d','m7 15 3-3 2.5 2.5L15 12l3 3');var c=document.createElementNS(ns,'circle');[['cx','8'],['cy','9'],['r','1']].forEach(function(a){c.setAttribute(a[0],a[1])});s.append(r,p,c);return s}
function glyph(kind){var ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg');[['viewBox','0 0 24 24'],['width','16'],['height','16'],['fill','none'],['stroke','currentColor'],['stroke-width','1.8'],['stroke-linecap','round'],['stroke-linejoin','round'],['aria-hidden','true']].forEach(function(a){s.setAttribute(a[0],a[1])});var d={readability:'M12 3 3 7l9 4 9-4-9-4ZM3 12l9 4 9-4M3 17l9 4 9-4',dim:'M12 4v2M12 18v2M4 12h2M18 12h2M6.3 6.3l1.4 1.4M16.3 16.3l1.4 1.4M6.3 17.7l1.4-1.4M16.3 7.7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',alpha:'M12 3c3 4 6 7 6 10a6 6 0 0 1-12 0c0-3 3-6 6-10Z',blur:'M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM12 18a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM18 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',sound:'M4 9v6h4l5 4V5L8 9H4ZM16 9a4 4 0 0 1 0 6',import:'M4 5h16v14H4zM4 15l4-4 4 4 3-3 5 5M9 9h.01',skin:'M4 9h16l-1 10H5L4 9ZM8 9a4 4 0 0 1 8 0',library:'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',clear:'M4 7h16M9 7V5h6v2M7 7l1 13h8l1-13M10 11v5M14 11v5'}[kind];if(!d)return null;var p=document.createElementNS(ns,'path');p.setAttribute('d',d);s.appendChild(p);var box=document.createElement('span');box.className='bc-desktop-glyph';box.dataset.kind=kind;box.appendChild(s);return box}
var entry;
if(settingsMode){
  entry=document.createElement('span');entry.id=ENTRY;entry.hidden=true;entry.setAttribute('aria-hidden','true');
}else if(mountPoint.footer){
  entry=node('button','bc-doubao-footer');entry.id=ENTRY;entry.type='button';
  entry.style.cssText='display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;padding:0;border:0;border-radius:8px;background:transparent;color:inherit;cursor:pointer';
  entry.setAttribute('aria-label',CFG.strings.entry);entry.title=CFG.strings.entry;entry.append(icon());
}else if(CFG.mount==='cursor'){
  entry=anchor.cloneNode(true);entry.id=ENTRY;entry.setAttribute('role','button');entry.setAttribute('tabindex','0');entry.setAttribute('aria-label',CFG.strings.entry);entry.setAttribute('data-selected','false');entry.setAttribute('data-action-id','beauticode-background');
  var label=entry.querySelector('.ui-sidebar-menu-button-label')||entry.querySelector('.agent-sidebar-cell-text');if(label)label.textContent=CFG.strings.entry;
  var iw=entry.querySelector('.ui-sidebar-menu-button-icon-wrapper')||entry.querySelector('.agent-sidebar-cell-icon');if(iw)iw.replaceChildren(icon());
}else{
  entry=anchor.cloneNode(false);entry.id=ENTRY;entry.removeAttribute('data-expand');entry.setAttribute('data-testid','beauticode-background-entry');
  var navRow=anchor.firstElementChild.cloneNode(false);navRow.setAttribute('role','button');navRow.setAttribute('tabindex','0');var outer=node('div','flex w-full items-center justify-between'),inner=node('div','truncate ml-[8px] flex-1 min-w-0 s-font-small flex items-center'),entryLabel=node('span','font-medium',CFG.strings.entry);inner.appendChild(entryLabel);outer.appendChild(inner);navRow.append(icon(),outer);
  entry.appendChild(navRow);
}
entry.setAttribute('data-bc-desktop',CFG.kind);
if(settingsMode)document.documentElement.appendChild(entry);
else if(mountPoint.footer)anchor.insertAdjacentElement('beforebegin',entry);
else anchor.insertAdjacentElement('afterend',entry);

`;
}
