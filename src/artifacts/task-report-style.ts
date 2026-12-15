// A report is also a standalone download. All fonts, colors and layout must work offline.
export const reportCss = `
:root{color-scheme:light;--ink:#142541;--sub:#53657b;--quiet:#64748b;--paper:#fff;--surface:#f6f8fc;--rule:#dde5f0;--accent:#174fc8;--tint:#edf3ff;--ok:#097455;--warn:#915107;--red:#b33235}
:root[data-theme=dark]{color-scheme:dark;--ink:#ebf0f9;--sub:#b6c3d6;--quiet:#a0b0c8;--paper:#141b29;--surface:#1d2738;--rule:#334156;--accent:#93b6ff;--tint:#213456;--ok:#5fdac0;--warn:#ffd08d;--red:#ff9894}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:1020px;margin:auto;padding:clamp(20px,3.3vw,42px) clamp(16px,4.8vw,52px) 52px}
h1,h2,p,ul,dl,ol,dd{margin:0}h1{font-size:clamp(21px,2.4vw,28px);line-height:1.42;letter-spacing:-.02em;margin-top:8px;text-wrap:pretty}h2{font-size:17px;line-height:1.5}
header{margin-bottom:22px}.eyebrow,.line,.toolbar,.time-lead{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap}
.eyebrow{color:var(--accent);font-size:13px;font-weight:650}time,small,.hint,dt,.offset,.turn-ref{color:var(--sub);line-height:1.55;font-size:13px;font-weight:400}
.eyebrow .tag,.line button{margin-left:auto}.tag{font-size:12px;background:var(--tint);color:var(--accent);padding:3px 9px;border-radius:5px;font-weight:600}
section,aside{margin-top:26px}ul{padding-left:1.25em}li::marker{color:var(--accent)}ul li+li{margin-top:7px}ul,h2+.hint,.line+ul{margin-top:8px}
aside{background:var(--surface);padding:16px 20px;border-left:3px solid var(--rule);color:var(--sub);font-size:14px}aside h2{font-size:15px;color:var(--ink)}
button{color:var(--accent);font:inherit;font-size:13px;border:0;border-radius:6px;padding:6px 9px;background:transparent;cursor:pointer;min-height:32px}
button:active,button[aria-pressed=true]{color:var(--accent);background:var(--tint)}
a{color:var(--accent);text-decoration:none}sup{font-size:.72em;line-height:0;padding-inline:2px}summary{cursor:pointer}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
@media(hover:hover){button:hover,summary:hover,a:hover{color:var(--accent);background:var(--surface)}}
.host,.turn-ref{display:none}.embedded .host,.timeline:not([data-filter=all]) .turn-ref{display:inline-block}.embedded .offline{display:none}
.stats,.parts{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:18px 14px;padding:16px 0;border-block:1px solid var(--rule)}
.stats dd,.parts dd{font-size:22px;font-weight:650;line-height:1.4;margin-top:4px}.parts{border:0;padding:0 0 10px}.parts dd{font-size:18px}
.scope-line{font-size:14px;color:var(--sub);background:var(--surface);padding:12px 16px;border-radius:8px;margin:16px 0}.scope-line b{color:var(--ink);margin-right:12px}
.toolbar,.time-lead{justify-content:space-between;margin:24px 0 8px}.filters{display:flex;gap:4px}.filters button{color:var(--sub)}.filters button[aria-pressed=true]{color:var(--accent);font-weight:650}
nav{display:grid;grid-template-columns:repeat(auto-fit,minmax(124px,1fr));margin-top:16px;gap:8px}
nav button{background:var(--surface);text-align:left;color:var(--ink);font-weight:550;display:flex;flex-direction:column;padding:10px 12px;line-height:1.5;text-wrap:balance}
nav button small{color:var(--accent);display:flex;width:100%;justify-content:space-between;margin-bottom:5px;font-size:12px}
nav button[data-issue] small{color:var(--red)}nav button:hover,.timeline li[data-kind=turn]:focus{background:var(--tint);color:var(--accent)}
.timeline,.values{padding:0;list-style:none;margin-top:16px}
.timeline li{display:grid;grid-template-columns:88px minmax(0,1fr) auto;gap:0 12px;padding:0 10px 0 0;position:relative;font-size:14px}
.timeline li[data-kind=turn]{background:var(--surface);border-radius:7px;margin:6px 0;scroll-margin-top:16px}
.timeline li[data-kind=source] .step{padding-left:44px;font-size:13px;color:var(--sub)}
.timeline li[data-kind=source] strong{font-weight:500}
.timeline[data-filter=tools] li:not([data-kind=tool]),.timeline[data-filter=issues] li:not([data-issue]),
.timeline[data-filter=key] li[data-kind=source]:not([data-issue]){display:none}
.timeline[data-filter=key] .turn-ref{display:none}
.step,.offset,.right{padding-block:13px}.step{position:relative;padding-left:24px;border-left:1px solid var(--rule)}
.step::before{content:"";position:absolute;top:20px;left:-5px;box-sizing:border-box;width:9px;height:9px;border:2px solid var(--quiet);background:var(--paper);border-radius:50%}
[data-kind=tool] .step::before{border-color:var(--ok)}[data-kind=turn] .step::before{background:var(--accent);border-color:var(--accent);box-shadow:0 0 0 4px var(--tint)}
[data-issue] .step::before{border-color:var(--red)}.offset{text-align:right;font-size:12px;padding-top:16px}
.step p{font-size:13px;color:var(--sub);margin-top:3px}.step .line{gap:4px 10px}.step button{padding:0 4px;min-height:24px}
code,pre{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:var(--sub)}
.right{display:flex;justify-content:flex-end;gap:3px 12px;white-space:nowrap;text-align:right;align-items:baseline;font-size:13px}.right b{font-weight:550}
.state{color:var(--ok);font-size:12px}[data-issue] .state,[data-issue] .step p,.span em{color:var(--red)}
.record{padding:12px 0;border-bottom:1px solid var(--rule)}.record summary{font-weight:550}.record small{margin-left:10px}.record p{margin-top:7px}
pre{background:var(--surface);padding:12px;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:6px}
.time-lead strong{font-size:29px;margin-left:6px}.stack,.rail{background:var(--surface);height:12px;display:flex;border-radius:5px;overflow:hidden}.stack{height:16px;margin:16px 0}
.model{background:#4476e9}.tool{background:#139886}.wait,.clarification{background:#e3a23b}.source,.compaction{background:#9376d8}.other{background:#94a4b9}
.parts i{display:inline-block;width:9px;height:9px;margin-right:6px;border-radius:2px}.parts small{margin-left:6px}
.span{border-bottom:1px solid var(--rule)}.span summary{display:grid;grid-template-columns:minmax(0,35%) 1fr 90px;align-items:center;gap:12px;padding:11px 0;font-size:14px}
.span summary::marker,.span summary::-webkit-details-marker{display:none}.span summary>span:first-child::before{content:"＋";margin-right:7px;color:var(--sub)}.span[open] summary>span:first-child::before{content:"−"}
.span b{text-align:right;font-size:13px;font-weight:550}.rail{position:relative;background:repeating-linear-gradient(90deg,var(--rule) 0 1px,var(--surface) 1px 25%)}.rail i{position:absolute;height:100%;min-width:2px;border-radius:3px}
.span[data-status=error] .rail i{background:#da5661}.span em{font-size:12px;font-style:normal;padding-left:8px}.span .hint{margin:0 0 14px 20px}
.scopes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,350px),1fr));gap:16px;align-items:start}
.scope{margin:0;border:1px solid var(--rule);border-radius:12px;padding:20px;min-width:0}.scope h2{margin:10px 0}.scope.pending{color:var(--warn)}
.scope dl>div,.basis dl>div{display:grid;grid-template-columns:6em 1fr;gap:8px;padding:9px 0;border-top:1px solid var(--rule);align-items:baseline;font-size:14px;color:var(--ink)}
.basis dl{margin-top:14px}
.scope button{padding:3px 0;min-height:25px}
[data-report=brief] main{max-width:888px}
[data-report=brief] header{border-top:4px solid var(--accent);padding-top:16px}
[data-report=brief] h1{font-size:clamp(25px,3.7vw,34px);margin-top:16px}
[data-report=brief] section:not(.lead){border-top:1px solid var(--rule);padding-top:19px}
.lead{margin-top:0;background:var(--tint);padding:18px 22px;border-radius:10px}
.lead h2{color:var(--accent);font-size:14px}.lead p{font-size:clamp(17px,2.1vw,21px);font-weight:550;margin-top:6px;line-height:1.7}
.cited-value{display:inline-block;max-width:100%;vertical-align:baseline}
.values li{display:grid;grid-template-columns:1fr minmax(0,36%) auto;gap:12px;align-items:center;padding:11px 0;border-top:1px solid var(--rule)}
.values li:target{background:var(--tint)}.values small{display:block}.values b{text-align:right;font-size:19px}.values strong{font-weight:550}
dialog{width:min(480px,90vw);background:var(--paper);color:var(--ink);border:1px solid var(--rule);border-radius:12px;padding:20px}
dialog::backdrop{background:#0c18366b}dialog textarea{width:100%;background:var(--paper);color:inherit;font:inherit;border:1px solid var(--rule);padding:9px;border-radius:6px;resize:vertical;margin:12px 0}
dialog h2+p{max-height:24vh;overflow:auto}dialog .line{justify-content:flex-end}dialog button:last-child{background:var(--accent);color:var(--paper);margin-left:0}
@media(max-width:640px){
  .stats,.parts{grid-template-columns:1fr 1fr}.stats dd{font-size:18px}.parts dd{font-size:16px}
  .eyebrow{gap:6px}time{font-size:11px}.scope,.lead{padding:15px}
  .timeline li{grid-template-columns:minmax(0,1fr) auto;padding-left:8px;gap:0 5px}.offset{display:none}
  .step{padding-left:14px}.timeline li[data-kind=source] .step{padding-left:22px}.step button{margin-left:0}
  .right{flex-direction:column;align-items:flex-end;justify-content:flex-start;font-size:12px}
  .span summary{grid-template-columns:1fr auto;gap:6px}.span .rail{grid-column:1/-1;grid-row:2;height:8px}
  .values li{grid-template-columns:1fr auto;gap:4px}.values b{grid-row:2;grid-column:1/-1;text-align:left}
  .filters{gap:2px;flex-wrap:wrap}.filters button{padding:7px 8px}.scopes{gap:12px}
}
@media print{.filters,.host,.ask,nav{display:none!important}main{padding:0}.scope,.lead,figure,li,.span{break-inside:avoid}}
`;
