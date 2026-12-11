/** Source-backed controls for the selected EU AI Act provisions. */
const months = 'January February March April May June July August September October November December'.split(' ');
const month = `(?:${months.join('|')})`;
const calendarDate = String.raw`\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\s+${month}\s+\d{4}|${month}\s+\d{1,2},?\s+\d{4})\b`;
const apply = /\b(?:appl(?:y|ies|ied|ication|icable)|commenc(?:e|es|ed|ement)|starts?|begins?|takes? effect)\b/i;
const entry = /\b(?:entr(?:y|ies) into force|enter(?:s|ed)? into force)\b/i;
const general = /\b(?:general(?:ly)? (?:application|date of application|applies|applied|apply)|default (?:application|date)|(?:the |this )(?:regulation|ai act) (?:as a whole |generally )?(?:shall )?appl(?:y|ies|ied)|(?:application of|apply to) the (?:entire |whole )?(?:act|regulation)\b)/i;
const literacy = /\b(?:AI literacy|Article\s+4\b)/i;
const chapters = /\bchapters?\s+([IVX]+)(?:\s+(?:and|&)\s+([IVX]+))?\b/gi;
const articleFive = /\bArticle\s+5\b/i;
const specified = /\b(?:specified|listed|certain|selected|some|points?|paragraphs?|provisions?)\b|\(\d+\)/i;
const editionRole = /\b(provider|deployer|importer|distributor|manufacturer)s?\b/gi;

function dateMentions(text) {
  return [...text.matchAll(new RegExp(calendarDate, 'gi'))].map(([value]) => {
    const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    let normalized;
    if (parts) {
      normalized = value;
    } else {
      const name = value.match(new RegExp(month, 'i'))[0];
      const [day, year] = value.match(/\d+/g);
      const monthNumber = months.findIndex((item) => item.toLowerCase() === name.toLowerCase()) + 1;
      normalized = `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`;
    }
    const parsed = new Date(`${normalized}T00:00:00Z`);
    return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === normalized ? normalized : null;
  });
}

function namedChapters(text) {
  return [...new Set([...text.matchAll(chapters)].flatMap(([, first, second]) =>
    [first.toUpperCase(), second?.toUpperCase()].filter(Boolean)))];
}

export function passageFacts(source) {
  const [head] = source.provision.split('/');
  if (head !== 'art_113') return [];
  const dates = dateMentions(source.text);
  if (source.provision === 'art_113/default' && apply.test(source.text) && dates.length === 1 && dates[0]) {
    return [{ scope: 'general', date: dates[0] }];
  }
  if (source.provision === 'art_113/entry-into-force' && entry.test(source.text) && dates.length === 1 && dates[0]) {
    return [{ scope: 'entry', date: dates[0] }];
  }
  if (source.provision !== 'art_113/a') return [];

  // A replacement point may keep the Chapter I/II date and add a separate
  // date for specified Article 5 provisions. Bind each date to its own clause.
  const segments = source.text.split(new RegExp(`(${calendarDate})`, 'gi'));
  const facts = [];
  for (let offset = 1; offset < segments.length; offset += 2) {
    const text = segments[offset - 1];
    const date = dateMentions(segments[offset])[0];
    if (!date || !apply.test(text)) continue;
    if (articleFive.test(text)) facts.push({ scope: 'specified_article_5', date });
    for (const chapter of namedChapters(text)) facts.push({ scope: `chapter_${chapter}`, date });
  }
  return facts;
}

function clauseScopes(text) {
  if (entry.test(text)) return ['entry'];
  const scopes = [];
  if (general.test(text)) scopes.push('general');
  if (literacy.test(text)) scopes.push('literacy');
  if (articleFive.test(text)) scopes.push(specified.test(text) ? 'specified_article_5' : 'all_article_5');
  scopes.push(...namedChapters(text).map((chapter) => `chapter_${chapter}`));
  return scopes;
}

function roles(text) {
  return [...new Set([...text.matchAll(editionRole)].map(([, role]) => role.toLowerCase()))];
}

function unsupportedLiteracyRole(clause, cited) {
  if (!literacy.test(clause)) return false;
  const requested = roles(clause);
  if (!requested.length) return false;
  const article = cited.filter(({ provision }) => provision === 'art_4');
  if (!article.length && !/\b(?:must|required|responsible|shall|dut(?:y|ies)|obligations?)\b/i.test(clause)) return false;
  const supported = new Set(article.flatMap(({ text }) => roles(text)));
  if (requested.some((role) => !supported.has(role))) return true;
  if (/\b(?:only|solely|exclusively)\b/i.test(clause) && requested.length < supported.size) return true;
  return /\b(?:providers|deployers)\s+(?:are\s+not\s+required\s+to|(?:do|does)\s+not\s+ha(?:ve|s)\s+to)\s+(?:take|adopt|implement)\s+measures\b/i.test(clause);
}

/**
 * Null means no bounded claim check failed. It does not establish unrestricted
 * entailment. Call with the actual cited evidence rows and the retrieved set.
 */
export function claimGroundingReason(text, cited, availableEvidence = cited) {
  const namedAnnexPoint = /\bAnnex\s+III(?:,?\s+(?:at\s+)?(?:point|section))\s+(\d+)\b/gi;
  const annexPoints = (value) => [...value.matchAll(namedAnnexPoint)].map(([, point]) => point);
  if (annexPoints(text).some(point => !cited.some(row =>
    /^(?:anx|annex)[_-]III\/(\d+)(?:\/|$)/i.exec(row.provision)?.[1] === point ||
    annexPoints(row.text).includes(point)))) {
    return 'unsupported_annex_classification';
  }
  const deniesDocumentation = /\b(?:no\s+(?:need|requirement|obligation)\s+to\s+document|(?:need|does)\s+not\s+(?:need\s+to\s+)?document|do\s+not\s+(?:need|have)\s+to\s+document)\b/i;
  if (deniesDocumentation.test(text) && cited.some(row =>
    row.provision === 'art_6/4' && /\bshall document its assessment\b/i.test(row.text))) {
    return 'contradictory_documentation_requirement';
  }
  const citedDates = new Set(cited.flatMap(({ text }) => dateMentions(text)));
  const dates = dateMentions(text);
  if (dates.some((date) => !date || !citedDates.has(date))) return 'unsupported_citation_date';

  const known = cited.flatMap(passageFacts);
  const generalFacts = availableEvidence.flatMap(passageFacts).filter(({ scope }) => scope === 'general');
  const hasLiteracy = cited.some(({ provision }) => provision === 'art_4');
  const clauses = text.split(/(?:;|\.(?:\s|$)|,?\s+(?:but|whereas|while|and\s+the)\s+)/i);
  for (const clause of clauses) {
    const localDates = dateMentions(clause);
    // Chapter I/II commencement cannot substantiate the date for Article 50.
    if (localDates.length && /\bArticle\s+50\b/i.test(clause) && apply.test(clause) &&
        (!cited.some(({ provision }) => /^art_50(?:\/|$)/.test(provision)) ||
         !known.some(({ scope, date }) => scope === 'general' && localDates.includes(date)))) {
      return 'unsupported_applicability_scope';
    }
    if (unsupportedLiteracyRole(clause, cited)) return 'unsupported_claim_role';
    if (!localDates.length) continue;
    const relation = /,?\s+(earlier|later) than (?:the )?(?:general application date|default application date)\s*$/i.exec(clause);
    const scopes = clauseScopes(relation ? clause.slice(0, relation.index) : clause);
    if (relation && generalFacts.length) {
      const earlier = relation[1].toLowerCase() === 'earlier';
      if (localDates.some((date) => !generalFacts.some((fact) => earlier ? date < fact.date : date > fact.date))) {
        return 'contradictory_application_date';
      }
    }
    if (!scopes.length && apply.test(clause) && known.length) scopes.push('general');
    if (scopes.includes('general') && generalFacts.length &&
        localDates.some((date) => !generalFacts.some((fact) => fact.date === date))) {
      return 'contradictory_application_date';
    }
    for (const scope of scopes) {
      const supportedScope = scope === 'literacy' && hasLiteracy ? 'chapter_I' : scope;
      if (localDates.some((date) => !known.some((fact) => fact.scope === supportedScope && fact.date === date))) {
        return 'unsupported_applicability_scope';
      }
    }
  }
  return null;
}
