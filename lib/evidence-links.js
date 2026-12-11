/** Source-reviewed one-hop dependencies for the selected original EU AI Act edition. */
const original = '32024R1689-oj-en-2024-07-12';
const links = new Map([
  ['art_4', ['art_113/a', 'art_113/default']],
  ['art_26/5', ['art_12/1']],
  ['art_26/6', ['art_12/1']],
  ['art_27/1', ['art_27/4']],
]);

export function linkedProvisions(rows) {
  return [...new Set(rows.flatMap((row) =>
    row.version === original ? links.get(row.provision) ?? [] : []))].slice(0, 5);
}

export function prioritizeLinkedEvidence(ranked, linked, limit) {
  const ordered = new Map();
  const byProvision = new Map(linked.map((row) => [row.provision, row]));
  for (const row of ranked) {
    if (!ordered.has(row.provision)) ordered.set(row.provision, row);
    for (const provision of linkedProvisions([row])) {
      if (byProvision.has(provision) && !ordered.has(provision)) ordered.set(provision, byProvision.get(provision));
    }
  }
  return [...ordered.values()].slice(0, limit);
}
