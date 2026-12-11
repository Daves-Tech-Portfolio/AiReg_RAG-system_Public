import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";

const version = "32024R1689-oj-en-2024-07-12";
const authority = "https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng";
const wantedArticles = new Set(["art_4", "art_113"]);

function parseArticles(xml) {
  const articles = new Map();
  const stack = [];
  let active;
  const parser = new SaxesParser();

  // saxes does not resolve or fetch external DTDs or entities.
  parser.on("doctype", (declaration) => {
    if (declaration.includes("[")) throw new Error("Internal XML subsets are not supported");
  });
  parser.on("opentag", (tag) => {
    const node = { name: tag.name, attrs: tag.attributes, content: [] };
    if (wantedArticles.has(node.attrs.id)) {
      if (node.name !== "div" || active || articles.has(node.attrs.id)) {
        throw new Error(`Unexpected or duplicate article anchor: ${node.attrs.id}`);
      }
      node.chapter = stack.findLast((ancestor) => ancestor.attrs.id?.startsWith("cpt_"))?.attrs.id;
      articles.set(node.attrs.id, node);
      active = node;
    } else if (active) {
      stack.at(-1).content.push(node);
    }
    stack.push(node);
  });
  parser.on("text", (value) => {
    if (active) stack.at(-1).content.push(value);
  });
  parser.on("closetag", () => {
    if (stack.pop() === active) active = undefined;
  });
  parser.write(xml).close();

  for (const anchor of wantedArticles) {
    if (!articles.has(anchor)) throw new Error(`Missing article anchor: ${anchor}`);
  }

  return articles;
}

function children(node, name, className) {
  return node.content.filter(
    (child) => child.name === name && (className === undefined || child.attrs.class === className),
  );
}

function textContent(node) {
  const collect = (part) => typeof part === "string" ? part : part.content.map(collect).join("");
  return collect(node).replace(/\s+/gu, " ").trim();
}

function required(node, message) {
  if (!node) throw new Error(message);
  return node;
}

function title(article) {
  const wrapper = required(children(article, "div", "eli-title")[0], "Missing article title");
  return textContent(required(children(wrapper, "p", "oj-sti-art")[0], "Missing article title text"));
}

function firstColumnPoint(article, marker) {
  for (const table of children(article, "table")) {
    for (const body of children(table, "tbody")) {
      for (const row of children(body, "tr")) {
        const [label, body] = children(row, "td");
        if (label && textContent(label) === marker) {
          return textContent(required(body, `Missing Article 113 point ${marker} text`));
        }
      }
    }
  }
  throw new Error(`Missing Article 113 point ${marker}`);
}

function applicationDate(text) {
  const match = text.match(/shall apply from (\d{1,2} [A-Za-z]+ \d{4})[.;]$/);
  if (!match) throw new Error("Missing Article 113 application date");
  const date = new Date(`${match[1]} UTC`);
  if (Number.isNaN(date.valueOf())) throw new Error("Invalid Article 113 application date");
  return date.toISOString().slice(0, 10);
}

function passage(article, provision, text, appliesFrom) {
  return {
    provision,
    text,
    title: title(article),
    url: `${authority}#${article.attrs.id}`,
    appliesFrom,
  };
}

export function extractCellarPassages(snapshot, manifest) {
  const { source } = manifest;
  if (source?.document_version !== version || source.authority_url !== authority) {
    throw new Error("Unsupported official source identity");
  }
  if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0 || snapshot.length !== source.bytes) {
    throw new Error("Source snapshot size does not match the pinned manifest");
  }
  if (createHash("sha256").update(snapshot).digest("hex") !== source.sha256) {
    throw new Error("Source snapshot SHA-256 does not match the pinned manifest");
  }

  const xml = new TextDecoder("utf-8", { fatal: true }).decode(snapshot);
  const articles = parseArticles(xml);
  const literacy = articles.get("art_4");
  if (literacy.chapter !== "cpt_I") throw new Error("Article 4 is not in Chapter I");

  const literacyText = textContent(required(children(literacy, "p", "oj-normal")[0], "Missing Article 4 text"));
  const timing = articles.get("art_113");
  const timingParagraphs = children(timing, "p", "oj-normal");
  const entry = textContent(required(timingParagraphs[0], "Missing Article 113 first paragraph"));
  const general = textContent(required(timingParagraphs[1], "Missing Article 113 second paragraph"));
  const exception = firstColumnPoint(timing, "(a)");
  const generalDate = applicationDate(general);
  const exceptionDate = applicationDate(exception);
  if (generalDate !== source.default_application_date || !exception.startsWith("Chapters I and II ")) {
    throw new Error("Unexpected Article 113 timing rules");
  }

  const publication = new Date(`${source.publication_date}T00:00:00Z`);
  if (Number.isNaN(publication.valueOf()) || !entry.includes("twentieth day following")) {
    throw new Error("Unexpected Article 113 entry-into-force rule");
  }
  publication.setUTCDate(publication.getUTCDate() + 20);
  const entryDate = publication.toISOString().slice(0, 10);
  if (entryDate !== source.entry_into_force_date) {
    throw new Error("Entry-into-force date does not match the pinned manifest");
  }

  return [
    passage(literacy, "art_4", literacyText, exceptionDate),
    passage(timing, "art_113/entry-into-force", entry, entryDate),
    passage(timing, "art_113/default", general, generalDate),
    passage(timing, "art_113/a", exception, exceptionDate),
  ];
}
