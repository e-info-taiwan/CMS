export const panelCss = `
.eic-assist {font:15px/1.65 system-ui,sans-serif;color:#20383e}
.eic-assist dialog {box-sizing:border-box;position:fixed;inset:0 0 0 auto;margin:0;width:min(440px,100vw);height:100%;max-width:none;max-height:none;padding:0;border:0;color:inherit;background:#fff;box-shadow:-10px 0 35px #0d283026;overflow:auto;overscroll-behavior:contain}
.eic-assist dialog::backdrop {background:#13273342}
.eic-assist header,.eic-assist .actions {display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
.eic-assist header {position:sticky;top:0;background:white;border-bottom:1px solid #dde5e7;padding:14px 22px;font-size:18px;z-index:1}
.eic-assist .body {padding:20px 22px;overflow-wrap:anywhere}
.eic-assist h2 {font-size:19px;line-height:1.5;margin:5px 0 18px}
.eic-assist h3 {font-size:16px;margin:0 0 8px}
.eic-assist button {border:1px solid #acc3c6;border-radius:7px;background:white;color:#164850;font:inherit;font-size:14px;font-weight:600;padding:8px 11px;cursor:pointer}
.eic-assist button:hover:not(:disabled) {background:#e6f4f1;color:#164850}
.eic-assist button.primary {background:#08675d;color:white;border-color:#08675d}
.eic-assist button:disabled {opacity:.5;cursor:not-allowed}
.eic-assist .launch {position:fixed;right:18px;bottom:80px;z-index:25;padding:3px 17px 3px 8px;border-radius:24px;box-shadow:0 3px 14px #00262130}
.eic-assist .assistant-label {display:inline-flex;align-items:center;gap:6px;vertical-align:middle}
.eic-assist header .assistant-label svg {width:24px;height:30px}
.eic-assist fieldset,.eic-assist section {border:0;border-top:1px solid #d9e4e5;margin:22px 0 0;padding:16px 0;min-width:0}
.eic-assist legend {font-weight:650;padding:0 10px 0 0}
.eic-assist label,.eic-assist small {display:block;margin:12px 0 6px}
.eic-assist small {color:#50666a;font-size:13px}
.eic-assist textarea,.eic-assist input[type=datetime-local] {display:block;box-sizing:border-box;width:100%;font:inherit;color:inherit;border:1px solid #acc3c6;border-radius:7px;margin:6px 0 10px;padding:9px;resize:vertical}
.eic-assist p {white-space:pre-wrap;margin:5px 0 14px}
.eic-assist .before,.eic-assist .after,.eic-assist .choice {padding:10px 12px;background:#f2f5f6;border-radius:6px}
.eic-assist .after,.eic-assist .choice {background:#e8f6ef}
.eic-assist .choice {display:flex;align-items:baseline;gap:9px;cursor:pointer;margin:5px 0 12px}
.eic-assist [role=alert] {color:#a23324}
.eic-assist [role=status] {color:#096258;font-weight:600}
.eic-assist .drive input,.eic-assist .drive select {box-sizing:border-box;width:100%;padding:8px;border:1px solid #acc3c6;border-radius:7px;font:inherit}
.eic-assist .file {display:block;text-align:left;width:100%;margin:7px 0;overflow-wrap:anywhere}
.eic-assist .file small {margin:0;font-weight:400}
.eic-assist .doc,.eic-assist .sheet {max-height:50vh;overflow:auto;margin:12px 0;white-space:pre-wrap;border:1px solid #d9e4e5}
.eic-assist .doc {padding:12px}
.eic-assist .sheet table {border-collapse:collapse;font-size:14px}
.eic-assist .sheet th,.eic-assist .sheet td {padding:5px 8px;border:1px solid #d9e4e5;min-width:5em;max-width:16em}
.eic-assist .sheet th {background:#e8f6ef;min-width:2em;position:sticky;left:0}
.eic-assist .sheet thead {position:sticky;top:0;z-index:1}

.eic-assist dialog[open] {display:flex;flex-direction:column;width:min(480px,100vw)}
.eic-assist .body {display:flex;flex-direction:column;flex:1;padding:0 20px}
.eic-assist .thread {flex:1;padding:12px 0}
.eic-assist .welcome {padding:clamp(12px,12vh,110px) 4px 16px}
.eic-assist .welcome h2 {font-size:24px}
.eic-assist .welcome .actions {justify-content:flex-start;margin-top:16px}
.eic-assist .chat-tools {margin:0;border:0;padding:0}
.eic-assist .agent-answer {overflow-wrap:anywhere}
.eic-assist .agent-answer p {white-space:pre-line}
.eic-assist .agent-answer :is(ol,ul) {padding-left:1.5em;margin:6px 0}
.eic-assist .agent-answer :is(h1,h2,h3) {font-size:17px;line-height:1.5;margin:12px 0 6px}
.eic-assist .agent-answer pre,.eic-assist .agent-answer table {display:block;overflow:auto;max-width:100%}
.eic-assist .agent-answer :is(td,th) {border:1px solid #d9e4e5;padding:4px 8px}
.eic-assist .agent-answer a {color:#08675d}
.eic-assist .agent-steps {font-size:13px;color:#47646a;margin-bottom:10px}
.eic-assist .agent-steps code {font-size:12px}
.eic-assist .sources {padding-left:22px;font-size:14px}
.eic-assist .sources li {margin-bottom:10px}
.eic-assist .sources a {color:#08675d;text-underline-offset:3px}
.eic-assist .sources small {margin:0}
.eic-assist .mine {width:fit-content;max-width:85%;margin:14px 0 18px auto;background:#eaf2f2;border-radius:20px 20px 4px;padding:10px 15px}
.eic-assist .composer {position:sticky;bottom:0;background:white;padding:10px 0 12px;box-shadow:0 -8px 12px white}
.eic-assist .composer .actions {justify-content:flex-start}
.eic-assist .composer .actions button {font-size:13px;border-radius:18px;padding:5px 10px}
.eic-assist .prompt {border:1px solid #b6cacc;padding:10px;display:flex;gap:6px;align-items:end;border-radius:20px;box-shadow:0 3px 12px #1427320c}
.eic-assist .prompt:focus-within {border-color:#08675d}
.eic-assist .prompt textarea {border:0;outline:none;resize:none;margin:0;padding:3px 5px;max-height:25vh;field-sizing:content;min-height:3.6em}
.eic-assist .prompt button {font-size:23px;border-radius:50%;width:36px;flex:none;line-height:34px;padding:0}
.eic-assist .composer>small {margin:7px 0 0;font-size:12px}
.eic-assist summary {cursor:pointer;padding:9px 0;color:#126359;font-size:14px}
.eic-assist .extras[open] {max-height:42vh;overflow:auto}
.eic-assist .draft figure {margin:18px 0}
.eic-assist .draft figcaption {font-size:14px;color:#47646a;white-space:pre-wrap}
.eic-assist .draft .sheet td {min-width:7em;padding:8px}
.eic-assist .draft .sheet p {margin:0}
.eic-assist .draft img {width:100%;max-height:260px;object-fit:contain;border-radius:12px;background:#f4f7f7}
.eic-assist .thread {scroll-margin-bottom:220px}
.eic-assist .thread>div:last-child {scroll-margin-bottom:220px}
`
