/** 虚拟参赛插件界面样式（全部以 vc- 前缀隔离，颜色跟随工作台主题 token）。 */
export const CSS = `
.vc-root {
  --vc-radius: 12px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--text, #f6f7f9);
  font-family: var(--font, 'Segoe UI', system-ui, sans-serif);
  font-size: 14px;
  line-height: 1.55;
}
.vc-root * { box-sizing: border-box; }
.vc-panel {
  background: var(--surface, #1a1a1d);
  border: 1px solid var(--line, #26262a);
  border-radius: var(--vc-radius);
  padding: 16px;
}
.vc-panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}
.vc-title { margin: 0; font-size: 16px; line-height: 1.35; color: var(--text, #f6f7f9); }
.vc-subtitle { margin: 2px 0 0; font-size: 12px; color: var(--text-3, #9aa0ab); }
.vc-muted { color: var(--text-3, #9aa0ab); font-size: 12px; }
.vc-mono { font-variant-numeric: tabular-nums; }
.vc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.vc-grow { flex: 1 1 auto; min-width: 180px; }
.vc-sep { height: 1px; background: var(--line-soft, #202024); margin: 14px 0; }

.vc-choice-list { display: grid; gap: 8px; }
.vc-choice {
  width: 100%;
  display: block;
  text-align: left;
  background: var(--surface-2, #212124);
  color: var(--text, #f6f7f9);
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 11px 13px;
  cursor: pointer;
  font: inherit;
  transition: border-color .15s, background .15s;
}
.vc-choice:hover { border-color: var(--item-hover-border, #38383f); }
.vc-choice.is-selected { border-color: var(--brand-line, rgba(154,161,255,.45)); background: var(--brand-soft, rgba(154,161,255,.14)); }
.vc-choice-name { font-weight: 600; color: var(--text, #f6f7f9); }
.vc-choice-meta { margin-top: 3px; display: flex; flex-wrap: wrap; gap: 6px 10px; color: var(--text-3, #9aa0ab); font-size: 12px; }
.vc-choice-tags { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }

.vc-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 18px;
  border: 1px solid var(--line, #26262a);
  color: var(--text-2, #c6cad2);
  white-space: nowrap;
}
.vc-tag.success { color: var(--green, #4fd18b); border-color: var(--green-line, rgba(79,209,139,.42)); background: var(--green-soft, rgba(79,209,139,.13)); }
.vc-tag.warn { color: var(--amber, #f0c274); border-color: rgba(240,194,116,.42); background: var(--amber-soft, rgba(240,194,116,.13)); }
.vc-tag.error { color: var(--red, #ff8b93); border-color: rgba(255,139,147,.42); background: var(--danger-soft, rgba(255,139,147,.13)); }
.vc-tag.brand { color: var(--brand, #9aa1ff); border-color: var(--brand-line, rgba(154,161,255,.45)); background: var(--brand-soft, rgba(154,161,255,.14)); }

.vc-btn {
  appearance: none;
  border: 1px solid var(--line, #26262a);
  background: var(--surface-2, #212124);
  color: var(--text, #f6f7f9);
  border-radius: 8px;
  padding: 6px 13px;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  transition: background .15s, border-color .15s, opacity .15s;
}
.vc-btn:hover { background: var(--hover-bg, #232327); border-color: var(--item-hover-border, #38383f); }
.vc-btn:disabled { opacity: .55; cursor: not-allowed; }
.vc-btn.primary { background: var(--brand-fill, #4c55ee); border-color: var(--brand-fill, #4c55ee); color: #fff; }
.vc-btn.primary:hover:not(:disabled) { background: var(--brand-fill-hover, #5b62f5); border-color: var(--brand-fill-hover, #5b62f5); }
.vc-btn.danger { color: var(--red, #ff8b93); border-color: rgba(255,139,147,.42); background: var(--danger-soft, rgba(255,139,147,.13)); }
.vc-btn.ghost { background: transparent; }
.vc-btn.small { padding: 2px 9px; font-size: 12px; line-height: 18px; }
.vc-btn.link { background: transparent; border-color: transparent; color: var(--brand, #9aa1ff); padding: 2px 6px; }

.vc-setup-tabs { display: flex; gap: 4px; width: 100%; border-bottom: 1px solid var(--line, #26262a); }
.vc-setup-tab { appearance: none; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--text-3, #9aa0ab); padding: 6px 10px; cursor: pointer; font: inherit; font-size: 13px; }
.vc-setup-tab.is-active { color: var(--brand, #9aa1ff); border-bottom-color: var(--brand, #9aa1ff); font-weight: 600; }
.vc-external-link { display: inline-flex; align-items: center; text-decoration: none; }

.vc-select, .vc-input {
  min-width: 180px;
  max-width: 100%;
  border: 1px solid var(--line, #26262a);
  border-radius: 8px;
  background: var(--surface-inset, #141416);
  color: var(--text, #f6f7f9);
  padding: 5px 9px;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
}
.vc-select:focus, .vc-input:focus { outline: none; border-color: var(--brand-line, rgba(154,161,255,.45)); }

.vc-alert {
  border-radius: 9px;
  padding: 9px 12px;
  font-size: 13px;
  border: 1px solid var(--line, #26262a);
  background: var(--surface-2, #212124);
  color: var(--text-2, #c6cad2);
}
.vc-alert.error { color: var(--red, #ff8b93); border-color: rgba(255,139,147,.35); background: var(--danger-soft, rgba(255,139,147,.13)); }
.vc-alert.warn { color: var(--amber, #f0c274); border-color: rgba(240,194,116,.35); background: var(--amber-soft, rgba(240,194,116,.13)); }
.vc-alert.info { color: var(--text-2, #c6cad2); background: var(--info-soft, rgba(127,176,255,.13)); }
.vc-alert.success { color: var(--green, #4fd18b); border-color: var(--green-line, rgba(79,209,139,.42)); background: var(--green-soft, rgba(79,209,139,.13)); }

.vc-session-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 10px 16px; }
.vc-session-title { font-size: 17px; font-weight: 650; }
.vc-timer { font-size: 30px; line-height: 1.1; font-weight: 700; letter-spacing: .5px; font-variant-numeric: tabular-nums; color: var(--brand, #9aa1ff); }
.vc-timer.is-urgent { color: var(--red, #ff8b93); }
.vc-timer.is-finished { font-size: 20px; color: var(--text-2, #c6cad2); }

.vc-stats { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
.vc-stat {
  min-width: 88px;
  background: var(--surface-2, #212124);
  border-radius: 9px;
  padding: 8px 12px;
}
.vc-stat-label { display: block; font-size: 11px; color: var(--text-3, #9aa0ab); }
.vc-stat-value { display: block; font-size: 18px; line-height: 1.3; font-weight: 650; font-variant-numeric: tabular-nums; }
.vc-stat-value.green { color: var(--green, #4fd18b); }

.vc-table-wrap { overflow-x: auto; border-radius: 9px; }
.vc-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.vc-table th {
  text-align: left;
  font-weight: 500;
  font-size: 11px;
  color: var(--text-3, #9aa0ab);
  padding: 7px 8px;
  border-bottom: 1px solid var(--line, #26262a);
  white-space: nowrap;
}
.vc-table td { padding: 7px 8px; border-bottom: 1px solid var(--line-soft, #202024); vertical-align: middle; }
.vc-table tr:last-child td { border-bottom: 0; }
.vc-table td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.vc-table a { color: var(--brand, #9aa1ff); text-decoration: none; }
.vc-table a:hover { text-decoration: underline; }

.vc-history { display: flex; flex-direction: column; gap: 6px; }
.vc-history-item {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; background: var(--surface-2, #212124); border: 0; border-radius: 9px;
  color: var(--text, #f6f7f9); font: inherit; text-align: left; cursor: pointer;
}
.vc-history-item:hover { background: var(--hover-bg, #232327); }
.vc-history-title { font-weight: 550; }
.vc-history-meta { color: var(--text-3, #9aa0ab); font-size: 12px; }

.vc-empty { padding: 26px 10px; text-align: center; color: var(--text-3, #9aa0ab); font-size: 13px; }
.vc-loading { padding: 26px 10px; text-align: center; color: var(--text-3, #9aa0ab); font-size: 13px; }
.vc-loading::before {
  content: '';
  display: inline-block;
  width: 13px; height: 13px;
  margin-right: 7px;
  vertical-align: -2px;
  border: 2px solid var(--line, #26262a);
  border-top-color: var(--brand, #9aa1ff);
  border-radius: 50%;
  animation: vc-spin .8s linear infinite;
}
@keyframes vc-spin { to { transform: rotate(360deg); } }

.vc-notice {
  position: sticky;
  bottom: 0;
  align-self: flex-end;
  margin-left: auto;
  background: var(--brand-fill, #4c55ee);
  color: #fff;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  box-shadow: 0 6px 18px rgba(0,0,0,.18);
}
.vc-notice.error { background: var(--red, #ff8b93); color: #1a1a1d; }

.vc-footnote { font-size: 11px; color: var(--text-3, #9aa0ab); }
.vc-checkbox { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2, #c6cad2); cursor: pointer; }
.vc-checkbox input { accent-color: var(--brand-fill, #4c55ee); }

@media (max-width: 720px) {
  .vc-panel { padding: 12px; }
  .vc-timer { font-size: 25px; }
  .vc-stat { min-width: 74px; padding: 7px 10px; }
  .vc-choice-meta { gap: 3px 8px; }
  .vc-select, .vc-input { min-width: 140px; }
}
`;
