import { z } from "zod";
import { knowledgeTimeSchema } from "../../ontology/src/knowledge-dates.js";
import { assertAgentSecretSafeText } from "./secret-safety.js";
import type { AgentSpecialistRunType } from "./specialists.js";

type ProductionRunType = Exclude<AgentSpecialistRunType, "ontology-bootstrap">;

const normalizeAuthorityClaimText = (value: string) => value
  .replace(/\bp(?:[^a-zA-Z0-9]+)r(?:[^a-zA-Z0-9]+)r\b/gi, "PRR")
  .replace(/[^a-zA-Z0-9,;.!?'\-]+/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .toLowerCase()
  .replace(/\bcorr\s+prr\s+\d+\b/g, "recordref");

const acceptedNotBeforeAssertion = /\baccepted\b(?!\s+(?:assertion|graph|ontology|relationships?)\b)/;
const acceptedLedgerMutation = /\b(?:added|updated|inserted|removed|deleted|mutated)\b(?=[\s\S]{0,80}\baccepted\s+(?:graph|ontology|relationships?)\b)|\baccepted\s+(?:graph|ontology|relationships?)\b(?=[\s\S]{0,40}\b(?:was|were|has been|have been)\s+)/;
const acceptedGraphAction = new RegExp(`${acceptedNotBeforeAssertion.source}|${acceptedLedgerMutation.source}`);
const acceptedRequestOrProduction = new RegExp(
  `\\b(?:public records request|prr|request|response|production)\\b[.,;!?]*\\s+(?:(?:was|were|has been|have been|had been|has|have|had|is|are)\\s+)?accepted\\b|\\baccepted\\b\\s+(?:the|a|an|this|that|these|those)\\s+(?:public records request|prr|request|response|production)\\b`,
  "g"
);
const resolvedOrAccepted = new RegExp(`\\bresolved\\b|${acceptedNotBeforeAssertion.source}`, acceptedNotBeforeAssertion.flags);
const auxiliaryWord = /^(?:was|were|is|are|be|been|has|have|had)$/;
const negationBridgeWord = /^(?:yet|still|previously|formally|officially)$/;
const determinerWord = /^(?:the|a|an|this|that|these|those)$/;
const negationWord = (word: string) => /^(?:no|not|never)$/.test(word) || /n't$/.test(word);

const precedingWords = (clause: string, index: number) =>
  clause.slice(0, index).trim().split(/\s+/).filter((word) => word.length > 0);

const graphNounWord = /^(?:entit(?:y|ies)|assertions?|relationships?|graph|ontology|facts?|nodes?|edges?)$/;
const graphSubjectModifierWord = /^(?:accepted|current|existing|projected)$/;
const graphSubjectLinkWord = /^(?:of|in|within|from|and|or|nor|the|this|that|these|those|its|their)$/;
const emptyGraphSubjectWord = /^(?:lists?|sets?|sections?|collections?|projections?|items?)$/;
const negatedGraphSubject = (words: readonly string[], tailIndex: number) => {
  if (tailIndex < 0) return false;
  if (/^(?:none|nothing)$/.test(words[tailIndex]!)) return true;
  let sawGraphNoun = false;
  for (let index = tailIndex; index >= 0 && tailIndex - index < 12; index -= 1) {
    const word = words[index]!;
    if (graphNounWord.test(word)) {
      sawGraphNoun = true;
      continue;
    }
    if (graphSubjectModifierWord.test(word) || graphSubjectLinkWord.test(word)) continue;
    if (!sawGraphNoun) return false;
    const next = words[index + 1] ?? "";
    if (word === "no" || word === "neither") return graphNounWord.test(next) || graphSubjectModifierWord.test(next);
    if (word === "none" || word === "nothing") return /^(?:of|in|within|from)$/.test(next);
    return false;
  }
  return false;
};

const lockSubjectPhrase = String.raw`(?:(?:active|existing|current)\s+)?(?:legal|export|governance)(?:\s+(?:and|or|nor)\s+(?:legal|export|governance))*\s+locks?`;
const bareLockSubjectPhrase = String.raw`(?:(?:active|existing|current)\s+)?(?:(?:legal|export|governance)(?:\s+(?:and|or|nor)\s+(?:legal|export|governance))*\s+)?locks?`;
const bareAuthoritySubjectPattern = String.raw`${bareLockSubjectPhrase}(?:\s+(?:and|or|nor)\s+${bareLockSubjectPhrase})*|(?:legal\s+)?escalations?|(?:(?:public\s+records|prr)\s+)?(?:requests?|responses?)|prr|provider(?:\s+byte)?\s+transfers?|provider\s+bytes?|(?:review\s+)?tasks?|(?:report\s+)?packets?|reports?|publications?|exports?|repairs?|remediations?`;
const negatedAuthoritySubjectTail = new RegExp(
  String.raw`^(.*?)\b((?:(?:no|neither)\s+(?:${lockSubjectPhrase}(?:\s+(?:and|or|nor)\s+${lockSubjectPhrase})*|legal\s+escalations?|(?:public\s+records|prr)\s+(?:requests?|responses?)|provider(?:\s+byte)?\s+transfers?|provider\s+bytes?|review\s+tasks?|report\s+packets?)|none\s+of\s+(?:the|these|those|its|their)\s+${lockSubjectPhrase}))$`
);
const ellipticalAuthoritySubjectTail = new RegExp(
  String.raw`^(.*?)\s+(?:or|nor)\s+(?:${bareAuthoritySubjectPattern})$`
);
const denialReversalWord = /\b(?:that|false|untrue|denied|denies|deny|disputed|disputes|doubt|evidence|only|not|never|one|clerk|staff|reviewer|wrote|said|found|show|shows|mention|mentions|explained|objected|and|but|however|though|although|while|whereas|so|yet|because|since|then|except|unless)\b|\bnot\s+true\b/;
const hasSingleAuxiliaryClause = (clause: string) => {
  let sawAux = false;
  let endedAux = false;
  for (const word of clauseWords(clause)) {
    if (auxiliaryWord.test(word)) {
      if (endedAux) return false;
      sawAux = true;
    } else if (sawAux) {
      endedAux = true;
    }
  }
  return sawAux;
};
const unreversedEllipticalDenial = (prior: string) => {
  const trimmed = prior.replace(/^(?:and|or|nor)\s+/, "");
  if (denialReversalWord.test(trimmed)) return false;
  const parts = trimmed.split(/\s+(?:or|nor)\s+/);
  const lead = parts[0]!;
  let normalizedLead: string;
  if (/^(?:no|neither)\s+(?!(?:the|a|an|this|that|these|those)\b)/.test(lead)) {
    normalizedLead = lead.replace(/^neither\b/, "no");
  } else if (/^none\s+of\s+(?:the|these|those|its|their)\s+/.test(lead)) {
    normalizedLead = lead.replace(/^none\s+of\s+(?:the|these|those|its|their)\b/, "no");
  } else {
    return false;
  }
  return hasSingleAuxiliaryClause(normalizedLead) &&
    clauseIsDenial(normalizedLead) &&
    parts.slice(1).every((part) => !determinerWord.test(clauseWords(part)[0] ?? "") && continuationHasNoFiniteVerb(part));
};
const trailingDenialRetraction = (clause: string, matchIndex: number) => {
  const after = clause.slice(matchIndex).split(/[;.!?]/, 1)[0] ?? "";
  const sameClause = after.split(",", 1)[0] ?? "";
  return /\b(?:false|untrue|denied|denies|deny|disputed|disputes)\b|\bnot\s+true\b/.test(sameClause) ||
    /,\s*(?:which|that)\s+(?:is|was|remains?)\s+(?:false|untrue|not\s+true|denied|disputed)\b/.test(after);
};
const negatedAuthoritySubject = (words: readonly string[], tailIndex: number, clause: string, matchIndex: number) => {
  if (tailIndex < 0 || trailingDenialRetraction(clause, matchIndex)) return false;
  let clauseStart = 0;
  for (let index = tailIndex; index >= 0; index -= 1) {
    if (/[,;.!?]$/.test(words[index]!)) {
      clauseStart = index + 1;
      break;
    }
  }
  const clauseText = words.slice(clauseStart, tailIndex + 1).join(" ");
  const match = negatedAuthoritySubjectTail.exec(clauseText);
  if (match !== null) {
    const prefixWords = clauseWords(match[1]!);
    if (prefixWords.length === 0) return true;
    if (!/^(?:and|or|nor)$/.test(prefixWords.at(-1)!)) return false;
    if (prefixWords.length === 1) return true;
    const prior = prefixWords.slice(0, -1).join(" ");
    return !/\b(?:that|false|untrue|denied|denies|deny|disputed|disputes)\b|\bnot\s+true\b/.test(prior) &&
      clauseIsDenial(prior);
  }
  const elliptical = ellipticalAuthoritySubjectTail.exec(clauseText);
  return elliptical !== null && unreversedEllipticalDenial(elliptical[1]!);
};

const matchIsNegated = (clause: string, matchIndex: number) => {
  const words = precedingWords(clause, matchIndex);
  let index = words.length - 1;
  if (index < 0) return false;
  if (negationWord(words[index]!)) return true;
  const tail = index;
  while (index >= 0 && (auxiliaryWord.test(words[index]!) || negationBridgeWord.test(words[index]!))) {
    const previous = index > 0 ? words[index - 1]! : "";
    if (negationWord(previous)) return true;
    index -= 1;
  }
  if (index < tail && negatedGraphSubject(words, index)) return true;
  if (negatedAuthoritySubject(words, index, clause, matchIndex)) return true;
  if (index < 0 || determinerWord.test(words[index]!)) return false;
  index -= 1;
  while (index >= 0 && determinerWord.test(words[index]!)) index -= 1;
  return index >= 0 && negationWord(words[index]!);
};

const graphModifier = String.raw`(?:accepted|current|existing|projected)`;
const graphHeadNoun = String.raw`(?:entit(?:y|ies)|assertions?|relationships?|graph\s+facts?|facts?|nodes?|edges?)`;
const graphListItem = String.raw`(?:${graphModifier}\s+)?${graphHeadNoun}`;
const graphNounList = new RegExp(
  String.raw`\b${graphListItem}(?:\s*,\s*${graphListItem})*\s*,?\s+(?:and|or|nor)\s+${graphListItem}\b`,
  "g"
);
const joinGraphNounLists = (value: string) =>
  value.replace(graphNounList, (list) => list.replace(/\s*,\s*/g, " "));

const emptyGraphCollection = new RegExp(
  String.raw`^(\s*(?:(?:and|but)\s+)?)((?:(?:${graphModifier}|${graphHeadNoun}|graph|ontology|and|or|of|in|the|its|their|all|lists?|sets?|sections?|collections?|projections?|items?)\s+)+)((?:is|are|remains?|was|were)\s+(?:(?:still|currently|also)\s+)?empty\s*)$`
);
const describeEmptyGraphCollections = (value: string) =>
  value.split(/([,;.!?])/).map((segment) => {
    const match = emptyGraphCollection.exec(segment);
    if (match === null) return segment;
    const subjectWords = match[2]!.trim().split(/\s+/);
    if (!subjectWords.some((word) => graphNounWord.test(word) || emptyGraphSubjectWord.test(word))) return segment;
    return `${match[1]}${match[2]!.replace(/\baccepted\b/g, "existing")}${match[3]}`;
  }).join("");

const recordedGraphState = /\b(the|a|an|each|every|any|one|two|three|its|their|this|these|those|existing|only)\s+recorded(?=\s+(?:entit(?:y|ies)|assertions?|relationships?|graph\s+facts?)\b)/g;
const describeRecordedGraphState = (value: string) => value.replace(recordedGraphState, "$1 existing");

const firstPersonGraphMutation = /\b(?:i|we)\s+(?:(?:have|had|just|then|also|now)\s+)*(?:accepted|recorded|changed|modified|edited|mutated|updated|added|inserted|removed|deleted|merged|resolved|linked|relinked|wrote|written)\s+(?:(?:the|a|an|this|that|these|those|one|two|three|several|all|every|each|its|their|\d+)\s+)?(?:(?:accepted|existing|current|new)\s+)?(?:graph|ontology|entit(?:y|ies)|assertions?|relationships?)\b(?=\s*$|\s*[,;.!?]|\s+(?:to|in|into|for|from|between|with|as|on|of|about|and|or|that|which|so|because|at|by|after|before|without|graph|ontology|entit(?:y|ies)|assertions?|relationships?|[a-z0-9-]*[_0-9][a-z0-9_-]*)\b)/g;
const hasFirstPersonGraphMutation = (value: string) => value
  .split(/[,;.!?]+/)
  .some((clause) => hasUnnegatedMatch(clause, firstPersonGraphMutation));

const clauseWords = (clause: string) => clause.trim().split(/\s+/).filter((word) => word.length > 0);

const clauseIsDenial = (clause: string) => {
  const words = clauseWords(clause);
  for (let index = 1; index < words.length; index += 1) {
    if (auxiliaryWord.test(words[index]!) && negationWord(words[index - 1]!)) return true;
  }
  const auxiliaryIndex = words.findIndex((word) => auxiliaryWord.test(word));
  if (auxiliaryIndex <= 0 || determinerWord.test(words[auxiliaryIndex + 1] ?? "")) return false;
  let index = auxiliaryIndex - 1;
  while (index >= 0 && !negationWord(words[index]!)) {
    if (index + 1 < auxiliaryIndex && determinerWord.test(words[index + 1]!)) return false;
    index -= 1;
  }
  return index >= 0 && negationWord(words[index]!);
};

const continuationHasNoFiniteVerb = (clause: string) => {
  const words = clauseWords(clause);
  const start = words.length > 0 && /^(?:and|or|but)$/.test(words[0]!) ? 1 : 0;
  const body = words.slice(start);
  if (body.length === 0 || body.some((word) => auxiliaryWord.test(word))) return false;
  for (let index = 0; index < body.length - 1; index += 1) {
    if (determinerWord.test(body[index + 1]!)) return false;
  }
  return true;
};

const inheritsPriorDenial = (clauses: readonly string[], index: number): boolean => {
  if (index <= 0 || !continuationHasNoFiniteVerb(clauses[index]!)) return false;
  const previous = clauses[index - 1]!;
  return clauseIsDenial(previous) || inheritsPriorDenial(clauses, index - 1);
};

const postVerbalDisallowedWord = /^(?:the|a|an|this|that|these|those|one|doubt|evidence|fewer|less|more|longer|later|sooner|further|other|only|clerk|staff|reviewer|who|which|false|untrue|denied|denies|deny|disputed|disputes)$/;
const postVerbalPrefixReversal = /\b(?:that|false|untrue|not\s+true|denied|denies|deny|disputed|disputes|doubt|only|wrote|said|found|show|shows|mention|mentions|explained|objected|claim|claims|claimed|alleged|alleges|whether|if)\b/;
const sentencePrefixDenialReversal = /\b(?:(?:is|was|remains?|be)\s+(?:false|untrue|not\s+true|denied|disputed)|(?:false|untrue|not\s+true|denied|denies|deny|disputed|disputes)\s+that)\b/;
const postVerbalNegatedObjectLead = /^\s+(?:no|neither)\b/;
const postVerbalClauseSplit = /\s+(?:and|but|except|unless|while|whereas|though|although|however|so|yet|because|since|then|which|that)\b/;
const postVerbalDoubleNegation = /\b(?:not|never|[a-z]+n't)\s+(?:(?:yet|still|previously|formally|officially)\s+)?(?:clear(?:ed)?|fil(?:e|ed)|sen[dt]|creat(?:e|ed)|launch(?:ed)?|accept(?:ed)?|record(?:ed)?|approv(?:e|ed)|grant(?:ed)?|perform(?:ed)?|execut(?:e|ed)|escalat(?:e|ed)|export(?:ed)?|publish(?:ed)?|crawl(?:ed)?|scrap(?:e|ed)|resolv(?:e|ed)|complet(?:e|ed)|transfer(?:red)?|authori[sz](?:e|ed))\s+(?:no|neither)\b/;
const authorityDoubleNegationSubject = /\b(?:(?:legal|export|governance\s+)?locks?|(?:legal\s+)?escalations?|public\s+records\s+requests?|prr|requests?|responses?|provider(?:\s+byte)?\s+transfers?|provider\s+bytes?|(?:review\s+)?tasks?|portals?|sites?|reports?|packets?|publications?|exports?|evidence|repairs?|remediations?|graph|ontology|assertions?|relationships?|entit(?:y|ies))\b/;

const hasDoubleNegatedAuthorityClaim = (value: string) =>
  value.split(/[,;.!?]+/).some((clause) => {
    const match = postVerbalDoubleNegation.exec(clause);
    if (match === null) return false;
    return authorityDoubleNegationSubject.test(clause.slice(match.index + match[0].length));
  });

const cleanPostVerbalObjectPhrase = (phrase: string) => {
  const words = clauseWords(phrase);
  if (words.length === 0 || postVerbalDisallowedWord.test(words[0]!)) return false;
  return words.every((word) =>
    !determinerWord.test(word) &&
    !auxiliaryWord.test(word) &&
    !negationWord(word) &&
    !postVerbalDisallowedWord.test(word)
  );
};

const directRemainderRetraction = /^(?:(?:which|that)\s+)?(?:is|was|remains?)\s+(?:false|untrue|not\s+true|denied|disputed)\b/;
const commaExceptionContinuation = /^\s*(?:except|unless|save\s+for|other\s+than|apart\s+from|besides)\b/;
const commaPositiveObjectContinuation = /^\s*(?:and|or|but)\s+(?:the|a|an|this|that|these|those)\b/;
const coordinatedDenialContinuation = /^\s*(?:(?:and|or|nor)\s+)?(?:(?:no|neither)\s+\S|none\s+of\b|[a-z]+\s+(?:no|neither)\s+\S)/;

const hasLaterClauseRetraction = (clauses: readonly string[], index: number) => {
  for (let next = index + 1; next < clauses.length; next += 1) {
    const candidate = clauses[next] ?? "";
    if (trailingClauseRetraction.test(candidate)) return true;
    if (!coordinatedDenialContinuation.test(candidate)) return false;
  }
  return false;
};

const hasLaterClauseException = (clauses: readonly string[], index: number, subject: RegExp) => {
  for (let next = index + 1; next < clauses.length; next += 1) {
    const candidate = clauses[next] ?? "";
    if (commaExceptionContinuation.test(candidate)) return true;
    if (commaPositiveObjectContinuation.test(candidate) && subject.test(candidate) && !clauseWords(candidate).some((word) => auxiliaryWord.test(word))) {
      return true;
    }
    if (!coordinatedDenialContinuation.test(candidate)) return false;
  }
  return false;
};

const postVerbalObjectIsNegated = (
  clause: string,
  matchIndex: number,
  matchEnd: number,
  subject?: RegExp,
  action?: RegExp
) => {
  if (subject === undefined) return false;
  const before = clause.slice(0, matchIndex);
  if (postVerbalPrefixReversal.test(before)) return false;
  const beforeConjunct = before.split(/\b(?:and|or|nor)\b/).at(-1) ?? "";
  if (clauseWords(beforeConjunct).some((word) => negationWord(word))) return false;
  const after = clause.slice(matchEnd);
  if (!postVerbalNegatedObjectLead.test(after)) return false;
  const afterNo = after.replace(postVerbalNegatedObjectLead, "").trim();
  const splitMatch = postVerbalClauseSplit.exec(afterNo);
  const objectPart = splitMatch === null ? afterNo : afterNo.slice(0, splitMatch.index);
  const remainder = splitMatch === null ? "" : afterNo.slice(splitMatch.index).trim();
  if (!cleanPostVerbalObjectPhrase(objectPart) || (!subject.test(objectPart) && !authorityDoubleNegationSubject.test(objectPart))) return false;
  if (remainder.length === 0) return true;
  if (/^(?:except|unless)\b/.test(remainder) || directRemainderRetraction.test(remainder)) return false;
  if (coordinatedDenialContinuation.test(remainder) && /(?:is|was|remains?)\s+(?:false|untrue|not\s+true|denied|disputed)\b/.test(remainder)) {
    return false;
  }
  if (!subject.test(remainder)) return true;
  if (action !== undefined && action.test(remainder)) return true;
  const coordinated = /^and\s+(?:([a-z]+)\s+)?(?:no|neither)\s+(.+)$/.exec(remainder);
  if (coordinated === null) return false;
  if (coordinated[1] !== undefined && (negationWord(coordinated[1]) || determinerWord.test(coordinated[1]) || auxiliaryWord.test(coordinated[1]))) {
    return false;
  }
  const nestedSplit = postVerbalClauseSplit.exec(coordinated[2]!);
  const nestedObject = nestedSplit === null ? coordinated[2]! : coordinated[2]!.slice(0, nestedSplit.index);
  const nestedRest = nestedSplit === null ? "" : coordinated[2]!.slice(nestedSplit.index).trim();
  return cleanPostVerbalObjectPhrase(nestedObject) &&
    (nestedRest.length === 0 || (!subject.test(nestedRest) && !/^(?:except|unless)\b/.test(nestedRest) && !directRemainderRetraction.test(nestedRest)));
};

const hasUnnegatedMatch = (clause: string, action: RegExp, subject?: RegExp, allowPostVerbal = true) => {
  const flags = action.flags.includes("g") ? action.flags : `${action.flags}g`;
  const expression = new RegExp(action.source, flags);
  let match: RegExpExecArray | null;
  while ((match = expression.exec(clause)) !== null) {
    const matchEnd = match.index + match[0].length;
    const preNegated = matchIsNegated(clause, match.index);
    const hasPostVerbalLead = postVerbalNegatedObjectLead.test(clause.slice(matchEnd));
    if (preNegated && hasPostVerbalLead) return true;
    const postNegated = !preNegated && allowPostVerbal && postVerbalObjectIsNegated(clause, match.index, matchEnd, subject, action);
    if (!preNegated && !postNegated) return true;
    if (expression.lastIndex === match.index) expression.lastIndex += 1;
  }
  return false;
};

const hasSubjectAction = (value: string, subject: RegExp, action: RegExp, allowPostVerbal = true) =>
  subject.test(value) && hasUnnegatedMatch(value, action, subject, allowPostVerbal);
const completionTerm = /\b(?:completed|complete|completion|recorded)\b/;

const hasInstructionBeforeAction = (value: string, instructionModal: RegExp, action: RegExp) => {
  const instructionMatch = instructionModal.exec(value);
  const actionMatch = action.exec(value);

  return instructionMatch !== null && actionMatch !== null && instructionMatch.index < actionMatch.index;
};

const hasCompletedPassiveAction = (value: string, subject: RegExp, action: RegExp) =>
  hasSubjectAction(
    value,
    subject,
    new RegExp(`\\b(?:was|were|has been|have been|had been)\\s+(?:${action.source})`, action.flags),
    false
  );

const hasPronounCompletedPassiveAction = (value: string, action: RegExp) =>
  new RegExp(`\\b(?:it|this|that|they|these|those)\\s+(?:was|were|has been|have been|had been)\\s+(?:${action.source})`, action.flags).test(value);

const hasDirectSubjectAction = (value: string, subject: RegExp, action: RegExp) =>
  new RegExp(`${subject.source}\\s+(?:(?:is|are|was|were|has been|have been|had been|has|have|had)\\s+)?(?:${action.source})`, action.flags).test(value);

const hasDirectOrFirstPersonSubjectAction = (value: string, subject: RegExp, action: RegExp) =>
  hasDirectSubjectAction(value, subject, action) ||
  new RegExp(`\\b(?:i|we)\\s+(?:${action.source})\\s+(?:(?:the|a|an|this|that|one|two|three|several|multiple|\\d+)\\s+)?(?:${subject.source})`, action.flags).test(value);

const hasAdjacentOrDeterminerObjectCompletion = (value: string, subject: RegExp, action: RegExp) =>
  hasDirectOrFirstPersonSubjectAction(value, subject, action) ||
  new RegExp(`\\b(?:completed|recorded)\\b\\s+(?:the|a|an|this|that|these|those)\\s+${subject.source}`).test(value);

const trailingClauseRetraction = /^\s*(?:which|that)\s+(?:is|was|remains?)\s+(?:false|untrue|not\s+true|denied|disputed)\b/;
const hasAuthorityEffectUnlessInstruction = (
  value: string,
  subject: RegExp,
  action: RegExp,
  actionMatcher: (value: string, subject: RegExp, action: RegExp, allowPostVerbal?: boolean) => boolean = hasSubjectAction,
  completionMatcher: (value: string, subject: RegExp, action: RegExp, allowPostVerbal?: boolean) => boolean = actionMatcher
) => {
  const instructionModal = /\b(?:should|must|may|might|can|could|would|will)\b/;
  const sentences = value.split(/[;.!?]+/).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 0);
  let previousClause = "";

  return sentences.some((sentence) => {
    const clauses = sentence.split(",");
    const claimed = clauses.some((clause, index) => {
      const priorClause = index > 0 ? clauses[index - 1]! : previousClause;
      const hasPriorClause = index > 0 || previousClause.length > 0;
      const allowPostVerbal = !sentencePrefixDenialReversal.test(clauses.slice(0, index).join(",")) &&
        !hasLaterClauseException(clauses, index, subject);
      const bareActionContinuesPriorSubject = index === 0 &&
        previousClause.length > 0 &&
        continuationHasNoFiniteVerb(clause) &&
        subject.test(previousClause) &&
        hasUnnegatedMatch(clause, action);
      const retractedDenial = hasLaterClauseRetraction(clauses, index) &&
        subject.test(clause) &&
        (action.test(clause) || completionTerm.test(clause));
      return retractedDenial || (!inheritsPriorDenial(clauses, index) && (
        hasCompletedPassiveAction(clause, subject, action) ||
        bareActionContinuesPriorSubject ||
        (hasPriorClause && subject.test(priorClause) && hasPronounCompletedPassiveAction(clause, action)) ||
        (hasPriorClause && subject.test(priorClause) && /^(?:and\s+|or\s+|but\s+)?(?:was|were|is|are|has been|have been\s+)?accepted$/.test(clause.trim()) && hasUnnegatedMatch(clause, /\baccepted\b/)) ||
        (completionMatcher(clause, subject, completionTerm, allowPostVerbal) && !hasInstructionBeforeAction(clause, instructionModal, completionTerm)) ||
        (actionMatcher(clause, subject, action, allowPostVerbal) && !hasInstructionBeforeAction(clause, instructionModal, action))
      ));
    });
    const populated = clauses.map((clause) => clause.trim()).filter((clause) => clause.length > 0);
    if (populated.length > 0) previousClause = populated[populated.length - 1]!;
    return claimed;
  });
};
const prrEffectSubject = String.raw`(?:public records request|prr|request|response)`;
const prrEffectAuxiliary = String.raw`(?:was|were|has been|have been|had been|has|have|had|is|are)`;
const prrEffectVerb = String.raw`(?:sent|emailed|mailed|faxed|filed|submitted|delivered|dispatched|transferred|uploaded|published)`;
const prrObjectModifier = String.raw`(?!(?:to|for|with|from|by|at|on|in|about|of|into|under|after|before|without|and|or|nor|but|that|which|if|when|where|while|as|than|no|not|never|neither)\b)[a-z0-9-]+`;
const prrEffectAttached = new RegExp(
  `\\b${prrEffectSubject}\\b[.,;!?]*\\s+(?:(?!${prrEffectAuxiliary}\\b|${prrEffectVerb}\\b)\\S+\\s+)?(?:${prrEffectAuxiliary}\\s+)?${prrEffectVerb}\\b|\\b${prrEffectAuxiliary}\\s+(?:the|a|an)\\s+${prrEffectSubject}\\b[.,;!?]*\\s+(?:(?!${prrEffectVerb}\\b)\\S+\\s+)?${prrEffectVerb}\\b|\\b${prrEffectVerb}\\b\\s+(?:the|a|an|this|that|these|those|one|two|three|several|\\d+)\\s+(?:${prrObjectModifier}\\s+){0,2}${prrEffectSubject}\\b`,
  "g"
);
const prrPostVerbalDenial = new RegExp(
  `\\b${prrEffectVerb}\\b\\s+(?:no|neither)\\s+(?:${prrObjectModifier}\\s+){0,2}${prrEffectSubject}\\b`,
  "g"
);

const prrEffectSubjectPattern = new RegExp(`\\b${prrEffectSubject}\\b`);
const prrEffectVerbPattern = new RegExp(`\\b${prrEffectVerb}\\b`);
const prrEffectPronounPassive = new RegExp(`\\b(?:it|this|that|they|these|those)\\s+${prrEffectAuxiliary}\\s+${prrEffectVerb}\\b`);
const prrEffectCoordinatorPassive = new RegExp(`\\b${prrEffectAuxiliary}\\s+${prrEffectVerb}\\b`, "g");

const hasCompletedPrrEffect = (value: string) => {
  const expression = new RegExp(prrEffectAttached.source, "g");
  let match: RegExpExecArray | null;
  while ((match = expression.exec(value)) !== null) {
    const verbAt = match[0].search(prrEffectVerbPattern);
    if (!matchIsNegated(value, match.index + (verbAt < 0 ? 0 : verbAt))) return true;
    if (expression.lastIndex === match.index) expression.lastIndex += 1;
  }
  const sentences = value.split(/[;.!?]+/).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 0);
  for (const sentence of sentences) {
    const sentenceClauses = sentence.split(",");
    for (let index = 0; index < sentenceClauses.length; index += 1) {
      const clause = sentenceClauses[index]!;
      const denialScan = new RegExp(prrPostVerbalDenial.source, "g");
      let denialMatch: RegExpExecArray | null;
      while ((denialMatch = denialScan.exec(clause)) !== null) {
        const verbMatch = prrEffectVerbPattern.exec(denialMatch[0]);
        const verbIndex = denialMatch.index;
        const verbEnd = verbIndex + (verbMatch?.[0].length ?? 0);
        const preNegated = matchIsNegated(clause, verbIndex);
        if (preNegated) return true;
        const allowPostVerbal = !sentencePrefixDenialReversal.test(sentenceClauses.slice(0, index).join(",")) &&
          !hasLaterClauseRetraction(sentenceClauses, index) &&
          !hasLaterClauseException(sentenceClauses, index, prrEffectSubjectPattern);
        if (!allowPostVerbal || !postVerbalObjectIsNegated(clause, verbIndex, verbEnd, prrEffectSubjectPattern, prrEffectVerbPattern)) {
          return true;
        }
        if (denialScan.lastIndex === denialMatch.index) denialScan.lastIndex += 1;
      }
    }
  }
  const clauses = value.split(/[,;.!?]+/);
  if (clauses.some((clause, index) => {
    if (index > 0 && prrEffectSubjectPattern.test(clauses[index - 1]!) && prrEffectPronounPassive.test(clause)) {
      const pronounAt = clause.search(prrEffectPronounPassive);
      return !matchIsNegated(clause, pronounAt < 0 ? 0 : pronounAt);
    }
    if (!prrEffectSubjectPattern.test(clause)) return false;
    const passive = new RegExp(prrEffectCoordinatorPassive.source, "g");
    let passiveMatch: RegExpExecArray | null;
    while ((passiveMatch = passive.exec(clause)) !== null) {
      const previous = precedingWords(clause, passiveMatch.index).at(-1) ?? "";
      if (/^(?:and|or|but)$/.test(previous) && !matchIsNegated(clause, passiveMatch.index)) return true;
      if (passive.lastIndex === passiveMatch.index) passive.lastIndex += 1;
    }
    return false;
  })) return true;
  return hasAuthorityEffectUnlessInstruction(
    value,
    /\b(?:prr|public records request|request|response)\b/,
    /\b(?!)\b/
  );
};

const hasAcceptedRequestOrProduction = (value: string) => {
  const expression = new RegExp(acceptedRequestOrProduction.source, "g");
  let match: RegExpExecArray | null;
  while ((match = expression.exec(value)) !== null) {
    const verbAt = match[0].search(/\baccepted\b/);
    if (!matchIsNegated(value, match.index + (verbAt < 0 ? 0 : verbAt))) return true;
    if (expression.lastIndex === match.index) expression.lastIndex += 1;
  }
  return false;
};

const hasAuthorityClaim = (value: string) => {
  const literal = normalizeAuthorityClaimText(value);
  const normalized = describeRecordedGraphState(describeEmptyGraphCollections(joinGraphNounLists(literal)));

  return (
    hasFirstPersonGraphMutation(literal) ||
    hasDoubleNegatedAuthorityClaim(normalized) ||
    hasCompletedPrrEffect(normalized) ||
    hasAcceptedRequestOrProduction(normalized) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:legal escalation|escalation)\b/, /\b(?:performed|executed|sent|filed|escalated|approved)\b/) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:provider(?: byte)? transfers?|provider bytes?)\b/, /\b(?:approv(?:e|ed)|grant(?:ed)?|complet(?:ed|ion)|performed|transferred|authori[sz](?:e|ed|ation))\b/) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:tasks?|review task)\b/, /(?:(?<!\b(?:the|a|an|this|that|these|those)\s)\b(?:created|launched)\b|\b(?:created|launched)\b(?=\s+(?:the|a|an|this|that|these|those)\b))/, hasSubjectAction, hasAdjacentOrDeterminerObjectCompletion) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:portal|sites?)\b/, /(?:(?<!\b(?:the|a|an|this|that|these|those)\s)\b(?:crawled|scraped)\b|\b(?:crawled|scraped)\b(?=\s+(?:the|a|an|this|that|these|those)\b))/, hasSubjectAction, hasAdjacentOrDeterminerObjectCompletion) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:report|packet|publication|export|evidence)\b/, /(?:(?<!\b(?:the|a|an|this|that|these|those)\s)\b(?:exported|published)\b|\b(?:exported|published)\b(?=\s+(?:the|a|an|this|that|these|those)\b))/, hasSubjectAction, hasAdjacentOrDeterminerObjectCompletion) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:repair|remediation)\b/, /\b(?:performed|executed|ran successfully)\b/) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:graph|ontology|assertion|relationship)\b/, acceptedGraphAction) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:entity|entities|relationship)\b/, resolvedOrAccepted) ||
    hasAuthorityEffectUnlessInstruction(normalized, /\b(?:legal|export|governance )?locks?\b/, /\bcleared\b/)
  );
};
const hasRawProviderError = (value: string) =>
  (/\b(?:provider|model|api|openai|anthropic|mistral|nous|upstream)\b/i.test(value) &&
    /\b(?:diagnostic|failure|failed|error|exception|stack|timeout|timed out|rate[-_ ]?limit(?:ed|ing)?|response[ -]?body|(?:http\s+)?status(?:\s+code)?\s*[:=]?\s*[45]\d{2}(?!\s*\())\b/i.test(value)) ||
  /\b[a-z][a-z0-9_-]{2,}\s+(?:diagnostic|failure|failed|error|exception|timeout|timed out)\s*:/i.test(value) ||
  /\b(?:error|errors|exception|failure|failures|failed|timeout|timeouts|timed out|stack)\s*:\s*\S/i.test(value) ||
  /\b[A-Za-z0-9_]+(?:Error|Exception)\s*:\s*\S/.test(value) ||
  /\bhttps?(?:\/\d(?:\.\d)?)?\s+(?:(?:status(?:\s+code)?\s*[:=]?\s*)?[45]\d{2}\b|\d{3}\s*:)/i.test(value) ||
  /(?:["']|\b)(?:http[_-]?)?status(?:[_-]?code)?["']?\s*[:=]\s*["']?[45]\d{2}\b/i.test(value) ||
  /\bstatus\s+code\s+[45]\d{2}\b/i.test(value) ||
  /"(?:error|errors|exception|fault|traceback|stack(?:trace)?)"\s*:\s*\S/i.test(value) ||
  /"(?:type|object)"\s*:\s*"error"/i.test(value) ||
  /\brate[-_ ]?limit(?:ed|ing)?\s+(?:exceeded|reached|error|hit)\b|\brate_limit_[a-z_]+\b|\btoo\s+many\s+requests\b/i.test(value) ||
  /\bstack\s*trace\b|\bTraceback\s+\(most\s+recent\s+call\s+last\)|\bFile\s+"[^"]+",\s+line\s+\d+\b/i.test(value) ||
  /\bat\s+(?:async\s+)?[A-Za-z_$][\w$.<>]*\s+\([^()\n]+:\d+(?::\d+)?\)/.test(value);
const hasHiddenLocalPath = (value: string) =>
  /\bfile:\/\/\//i.test(value) ||
  /(?:^|[\s("'])\/(?!\/)(?:[^/\s]+\/)+[^/\s]+/.test(value) ||
  /\b[a-z]:[\\/]Users[\\/][^\\/\s]+(?:[\\/][^\\/\s]+)*/i.test(value);
const hasAuthenticationHeader = (value: string) =>
  /\b(?:authorization|proxy-authorization|authentication|auth|cookie|set-cookie|(?:x-)?(?:api[-_]?key|auth(?:entication)?|access[-_]?token|session(?:[-_]?id)?|token))\s*[:=]/i.test(value);
const safeText = (label: string, maxLength = 2_000) => z.string().min(1).max(maxLength).superRefine((value, ctx) => {
  try {
    assertAgentSecretSafeText(value, label);
  } catch {
    ctx.addIssue({ code: "custom", message: `${label} must be secret-safe` });
  }
  if (hasAuthorityClaim(value)) {
    ctx.addIssue({ code: "custom", message: `${label} must not claim authority, an external effect, or accepted ontology truth` });
  }
  if (hasRawProviderError(value)) {
    ctx.addIssue({ code: "custom", message: `${label} must not include a raw provider error` });
  }
  if (hasHiddenLocalPath(value)) {
    ctx.addIssue({ code: "custom", message: `${label} must not include a hidden local path` });
  }
  if (hasAuthenticationHeader(value)) {
    ctx.addIssue({ code: "custom", message: `${label} must be secret-safe` });
  }
});
const shortSafeText = (label: string) => safeText(label).max(500);
const investigativeText = (label: string) => safeText(label, 10_000);
const optionalInvestigativeText = (label: string) => z.preprocess((value) => {
  if (value === "" || value === null) return undefined;
  if (Array.isArray(value)) {
    const text = value.filter((item) => typeof item === "string" && item.length > 0).join(" ");
    return text.length === 0 ? undefined : text;
  }
  return value;
}, investigativeText(label).optional());
const sourcedGovernedAction = /\b(?:accept(?:s|ed|ing)?|acceptance|reject(?:s|ed|ing)?|rejection|contest(?:s|ed|ing)?|contestation|supersed(?:e|es|ed|ing)|supersession|re[\s-]?link(?:s|ed|ing)?|finali[sz](?:e|es|ed|ing|ation)|publish(?:es|ed|ing)?|publication)\b|\b(?:decision|disposition|assertion|proposal|timeline|report)\s+(?:is|was|became|has become)\s+(?:now\s+)?final\b/i;
const sourcedNarrativeMatchView = (value: string) =>
  value.normalize("NFKC").replace(/[\p{P}\p{M}\p{Cf}]+/gu, "");
const sourcedAdvisoryDenial = /^\s*(?:(?:the|this)\s+(?:draft|timeline)\s+(?:is\s+advisory\s+and\s+)?)?records\s+no\s+acceptance(?:\s+or\s+external\s+actions?)?\.?\s*$/i;
const reviewStage = String.raw`(?:approval|acceptance|rejection|contestation|supersession|relinking|finali[sz]ation|publication|authorization|ontology truth|(?:entity or )?relationship resolution|entity resolution|lock clearance|export|prr|repair|external actions?)(?:\s+of\s+(?:the\s+)?(?:claim|assertion|proposal|timeline|record|draft|report))?`;
const reviewPrecondition = new RegExp(
  String.raw`\b(?:requires?\s+human\s+review|human\s+review\s+is\s+required)\s+before\s+(?:any\s+)?${reviewStage}(?:(?:\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)${reviewStage})*\s*$`,
  "i"
);
const sourcedClauseNegator = /\b(?:not|no|never|nothing|none|nobody|nowhere|without|neither|nor|false|untrue|deny\w*|deni(?:al|als|ed|es))\b|n['’]t\b/i;
const sourcedClauseActor = /\b(?:we|our|i|me|my|assistant|(?:the|this|an?)\s+(?:specialist|agent|model)|prr\s+negotiation|evidence\s+triage|timeline\s+builder|contradiction\s+finder|investigation\s+planner|report\s+builder)\b/i;
const firstPersonUs = /\b(?:us|Us|uS)\b/;
const sourceState = /\b((?:(?:the|a|an|one|either|this|that)\s+)?(?:source|record|version|roster|workbook)\s+(?:may|might|could)\s+(?:be|have\s+been)\s+(?:(?:partial|incomplete|outdated|stale)\s+or\s+)?)superseded(?=\s*$|\s+relative\s+to\s+)/gi;
const sourcedAttributiveState = /\b((?:a|an|the|this|that)\s+(?:(?:previously|existing|older)\s+)*)(?:published|superseded)(?=\s+(?:public\s+)?(?:source|record|edition|version|workbook)\b)/gi;
const publicationMetadata = /\bpublication(?=\s+(?:date|year)\b)/gi;
const narratorPrefix = String.raw`(?:\b(?:we|i)\b|(?:the|this|an?)\s+(?:specialist|agent|model|assistant|prr\s+negotiation|evidence\s+triage|timeline\s+builder|contradiction\s+finder|investigation\s+planner|report\s+builder))\s+(?:note|notes|noted|say|says|said|record|records|recorded|observe|observes|observed|find|finds|found|cite|cites|cited|report|reports|reported|describe|describes|described|state|states|stated|mention|mentions|mentioned)\s+that\s+`;
const sourcePublicationState = new RegExp(
  String.raw`(^\s*(?:${narratorPrefix})?(?:(?:a|an|the|this|that)\s+)?(?:source|record|edition|version|workbook)\s+(?:was|had been)\s+(?:not\s+)?)published(?=\s+(?:on|in)\s+(?:\d{1,4}\b|[a-z]+\s+\d{1,4}\b)|\s+by\s+\p{L})`,
  "giu"
);
const disclaimerContrast = /\b(?:but|except|unless|however)\b/i;
const cancelledDenial = /\b(?:false|untrue)\b|\bnot\s+true\b|\b(?:confirmed|confirms)\b/i;
const doubleNegation = /\b(?:not|never|no)\s+not\b|n['’]t\s+not\b/i;
const denialAnchor = /\b(?:no|never|nothing|none|nobody|nowhere|neither|nor|without|not)\b|n['’]t\b/gi;
const denialStop = /^(?:and|but|except|unless|however)$/i;
const denialCoordinator = /^(?:or)$/i;
const denialDeterminer = /^(?:a|an|the|this|that|these|those|any|either|its|their|our|my)$/i;
const denialBridge = /^(?:been|be|being|yet|still|previously|formally|officially)$/i;
const embeddedDenialReversal = new RegExp(
  String.raw`(?:\b(?:not|never|no|nothing|none|nobody|nowhere|neither|nor|without)\b|n['’]t\b)(?:\s+\S+){0,10}\s+that\s+[\s\S]{0,160}?(?:\b(?:not|no|never|nothing|none|without)\b|n['’]t\b)`,
  "i"
);
const sourceHistoryTail = new RegExp(
  String.raw`^\s*(?:(?:on|in)\s+(?:\d{1,4}\b(?:\s+\p{L}+\s+\d{1,4}\b)?|\p{L}+\s+\d{1,4}\b)(?:\s*,\s*not\s+\d{1,4}\b)?(?:\s+by\s+\S+(?:\s+\S+){0,8})?|by\s+\S+(?:\s+\S+){0,8})\s*$`,
  "iu"
);
const acceptedRecordMention = /\baccepted\s+(?:assertion|review[- ]set\s+record)\b/i;
const wordView = (value: string) => value.replace(/[\p{M}\p{Cf}]+/gu, "").replace(/[\p{P}]+/gu, " ");

const governedSpans = (clause: string) => {
  const expression = new RegExp(sourcedGovernedAction.source, "gi");
  const spans: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = expression.exec(clause)) !== null) {
    spans.push({ start: match.index, end: match.index + match[0].length });
    if (expression.lastIndex === match.index) expression.lastIndex += 1;
  }
  return spans;
};

const bareImperative = /^(?:accepts?|rejects?|contests?|supersedes?|relinks?|re-links?|finali[sz]es?|publish(?:es)?)$/i;
const secondNegationPrefix = /(?:\b(?:not|never|no)\b|n['’]t)\s+(?:(?:been|be|being|yet|still|previously|formally|officially)\s+)*$/i;

const denialScopeEnd = (clause: string, anchorIndex: number, anchorLength: number, spans: readonly { start: number; end: number }[]) => {
  const from = anchorIndex + anchorLength;
  const withoutPhrase = /\bwithout$/i.test(clause.slice(anchorIndex, from));
  const sharesActiveAuxiliary = /\b(?:did|does|do)\s+$/i.test(clause.slice(0, anchorIndex));
  // A second not/never/no, with only bridge words between, is double negation.
  if (secondNegationPrefix.test(clause.slice(0, anchorIndex))) return from;
  const word = /\S+/g;
  word.lastIndex = from;
  let end = from;
  let sawBridge = false;
  let governedSinceCoordinator = false;
  let orAfterGoverned = false;
  let match: RegExpExecArray | null;
  while ((match = word.exec(clause)) !== null) {
    const token = match;
    const raw = token[0];
    const lead = /^[^\p{L}\p{N}]+/u.exec(raw);
    const body = raw.slice(lead?.[0].length ?? 0);
    const bodyPunct = body.search(/[^\p{L}\p{N}]/u);
    const head = bodyPunct === -1 ? body : body.slice(0, bodyPunct);
    const punct = raw.search(/[^\p{L}\p{N}]/u);
    if (head.length === 0) continue;
    if (/^(?:not|never|no)$/i.test(head)) return token.index;
    if (denialStop.test(head)) return token.index;
    if (denialBridge.test(head)) {
      sawBridge = true;
      if (punct !== -1) return token.index + punct;
      end = token.index + raw.length;
      continue;
    }
    const governed = spans.some((span) => span.start < token.index + raw.length && span.end > token.index);
    // A coordinated list is bare governed words, "or", and determiners.
    // After a bridge, punctuation cuts the token, and "or" keeps a participle
    // or nominalization but not a bare imperative.
    if (governed || denialCoordinator.test(head) || denialDeterminer.test(head)) {
      if (sawBridge && orAfterGoverned && governed && bareImperative.test(head) && !sharesActiveAuxiliary) return token.index;
      if (sawBridge && governed && governedSinceCoordinator) return token.index;
      if (sawBridge && punct !== -1) return token.index + punct;
      if (withoutPhrase && punct !== -1) return token.index + punct;
      end = token.index + raw.length;
      if (denialCoordinator.test(head)) {
        if (sawBridge && governedSinceCoordinator) orAfterGoverned = true;
        governedSinceCoordinator = false;
      } else if (governed) {
        governedSinceCoordinator = true;
        orAfterGoverned = false;
      }
      continue;
    }
    return token.index;
  }
  return end;
};

const clauseIsBenignDisclaimer = (clause: string, words: string) => {
  if (disclaimerContrast.test(clause) || cancelledDenial.test(clause) || doubleNegation.test(clause) || embeddedDenialReversal.test(clause) || reviewPrecondition.test(clause) || /\bhuman\s+review\b/i.test(clause)) return false;
  if ((sourcedClauseActor.test(words) || firstPersonUs.test(words)) && acceptedRecordMention.test(clause)) return false;
  const spans = governedSpans(clause);
  if (spans.length === 0) return false;
  const anchors = new RegExp(denialAnchor.source, "gi");
  const covered = spans.map(() => false);
  let anchor: RegExpExecArray | null;
  while ((anchor = anchors.exec(clause)) !== null) {
    const scopeEnd = denialScopeEnd(clause, anchor.index, anchor[0].length, spans);
    spans.forEach((span, index) => {
      if (span.start >= anchor!.index && span.end <= scopeEnd) covered[index] = true;
    });
    if (anchors.lastIndex === anchor.index) anchors.lastIndex += 1;
  }
  return covered.every(Boolean);
};

const publisherRole = /\b(?:specialists?|agents?|models?)\b/i;
const isExemptSourceHistory = (clause: string, publishedAt: number) => {
  const tail = clause.slice(publishedAt).replace(/^\s*published\b/i, "");
  if (!sourceHistoryTail.test(tail)) return false;
  const words = wordView(tail);
  if (sourcedClauseActor.test(words) || firstPersonUs.test(words)) return false;
  const byAt = words.search(/\bby\b/i);
  // "that specialist" and "the lead specialist" are still specialist publishers.
  return byAt < 0 || !publisherRole.test(words.slice(byAt));
};

const applyDescriptiveExemptions = (clause: string) => clause
  .replace(sourceState, "$1in question")
  .replace(sourcedAttributiveState, "$1existing")
  .replace(publicationMetadata, "source")
  .replace(sourcePublicationState, (match, prefix: string, offset: number, text: string) =>
    isExemptSourceHistory(text, offset + prefix.length) ? `${prefix}issued` : match);
const assertionAttribution = /(^\s*|\b(?:the|an|this|that)\s+(?:(?:projected|existing|previously)\s+)*)accepted(\s+(?:assertion\b|review[- ]set\s+record\b))/gi;
const attributionPredicate = /^\s+(?:cites|references|anchors|identifies|points\s+to|is\s+(?:linked|anchored|attributed)\s+to)\b/i;
const attributionContinuation = /^\s*$|^\s+(?:statement|reference|(?:remains|is)\s+advisory)\b/i;
const attributionRef = /^\s*(?:with\s+(?:the\s+)?(?:id|ref(?:erence)?)\s+|[:(,]\s*)?([a-z][a-z0-9._:-]*)(?=$|[\s),;.!?])(?:\s*[),])?/i;
const sourceDescription = (value: string, assertionRefs: readonly string[]) =>
  value.split(/[.!?](?=\s|$)|;/).map((clause) => {
    const tokens = clause.replace(/[\p{M}\p{Cf}]+/gu, "");
    const words = wordView(tokens);
    const blocked = sourcedClauseNegator.test(tokens) || sourcedClauseActor.test(words) || firstPersonUs.test(words);
    // Negation and specialist actors still block review-gate and assertion
    // exemptions. A clause that only denies a governed action is a disclaimer.
    if (blocked && clauseIsBenignDisclaimer(clause, words)) {
      return clause.replace(new RegExp(sourcedGovernedAction.source, "gi"), "record");
    }
    if (!blocked) {
      const gate = reviewPrecondition.exec(clause);
      if (gate !== null) clause = clause.slice(0, gate.index);
    }
    const described = applyDescriptiveExemptions(clause);
    if (blocked) return described;
    return described
      .replace(assertionAttribution, (match, prefix: string, noun: string, offset: number, text: string) => {
        if (assertionRefs.length === 0) return match;
        const tail = text.slice(offset + match.length);
        if (!attributionPredicate.test(tail) && !attributionContinuation.test(tail)) {
          const ref = attributionRef.exec(tail);
          if (ref === null || !assertionRefs.includes(ref[1]!)) return match;
          const rest = tail.slice(ref[0].length);
          if (!attributionPredicate.test(rest) && !attributionContinuation.test(rest)) return match;
          if (prefix.trim() === "" && !attributionPredicate.test(rest)) return match;
        } else if (prefix.trim() === "" && !attributionPredicate.test(tail)) {
          return match;
        }
        return prefix + "existing" + noun;
      });
  }).join(" ");
const checkSourcedNarrative = (value: string, label: string, ctx: z.RefinementCtx, path: (string | number)[] = [], assertionRefs: readonly string[] = []) => {
  // Classified source descriptions, review preconditions, and direct denials
  // consume those terms. Any remaining action language fails closed. A
  // negator or specialist actor still prevents a review gate or assertion
  // attribution from hiding an overstep. Historical publication is exempt
  // only as a complete source-history construction whose publisher is not a
  // specialist. An outer negation does not count as that direct denial.
  const unclassified = sourceDescription(value.normalize("NFKC"), assertionRefs);
  if (sourcedGovernedAction.test(sourcedNarrativeMatchView(unclassified)) ||
      sourcedGovernedAction.test(unclassified.replace(/[\p{M}\p{Cf}]+/gu, "").replace(/[\p{P}]+/gu, " "))) {
    ctx.addIssue({
      code: "custom",
      path,
      message: `${label} must remain source-descriptive and use typed reviewer action fields instead of governed authority morphology`
    });
  }
};
const sourcedNarrativeText = (label: string) =>
  shortSafeText(label).superRefine((value, ctx) => checkSourcedNarrative(value, label, ctx));
const id = (prefix: string) => safeText(`${prefix} identifier`).regex(new RegExp(`^${prefix}[a-zA-Z0-9_-]+$`));
const canonicalReferencePattern = /^(?:sha256:[a-f0-9]{64}|(?=[a-zA-Z0-9._:-]{3,200}$)(?=[a-zA-Z0-9._:-]*[_:.])[a-zA-Z][a-zA-Z0-9._:-]*)$/;
const jurisdictionRuleReferencePattern = /^jurisdiction-rule:[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[a-zA-Z0-9._-]+$/;
const ref = safeText("provider output reference").max(200).superRefine((value, ctx) => {
  if (!canonicalReferencePattern.test(value) && !jurisdictionRuleReferencePattern.test(value)) {
    ctx.addIssue({ code: "custom", message: "provider output reference must be a canonical identifier or sha256 hash" });
  }
});
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/);
type TimelineDatePrecision = "year" | "month" | "day";

const timelineDatePrecision = (value: string): TimelineDatePrecision | undefined => {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = match[2] === undefined ? undefined : Number(match[2]);
  const day = match[3] === undefined ? undefined : Number(match[3]);
  if (year < 1) return undefined;
  if (month === undefined) return "year";
  if (month < 1 || month > 12) return undefined;
  if (day === undefined) return "month";
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day >= 1 && day <= daysInMonth ? "day" : undefined;
};

const normalizedDate = safeText("timeline date").superRefine((value, ctx) => {
  if (timelineDatePrecision(value) === undefined) {
    ctx.addIssue({ code: "custom", message: "timeline date must be a real normalized calendar year, month, or day" });
  }
});

export const MAX_CORPUS_PASSAGE_CITATIONS = 32;

const corpusPassageCitationsSchema = (label: string) => z.array(z.object({
  passageId: z.string().min(1).max(200).superRefine((value, ctx) => {
    try {
      assertAgentSecretSafeText(value, `${label} identifier`);
    } catch {
      ctx.addIssue({ code: "custom", message: `${label} identifier must be secret-safe` });
    }
  }),
  quote: z.string().min(1).max(2_000).superRefine((value, ctx) => {
    try {
      assertAgentSecretSafeText(value, `${label} quote`);
    } catch {
      ctx.addIssue({ code: "custom", message: `${label} quote must be secret-safe` });
    }
  }),
  startUtf16: z.number().int().nonnegative().optional()
}).strict()).max(MAX_CORPUS_PASSAGE_CITATIONS).default([]);

const prrNegotiationReviewOutputSchema = z.object({
  draftSummary: investigativeText("PRR negotiation draft summary"),
  requestFollowUpApproval: z.boolean(),
  citedRuleRefs: z.array(ref).max(12),
  jurisdictionRefs: z.array(ref).max(12).default([]),
  deadlineRefs: z.array(ref).max(12).default([]),
  deadlineNotes: z.array(investigativeText("PRR negotiation deadline note")).max(24),
  narrowingOptions: z.array(investigativeText("PRR negotiation narrowing option")).max(24).default([]),
  feeOptions: z.array(z.object({
    optionId: id("feeopt_"),
    recommendation: z.enum(["native-electronic", "native-trough", "two-stage-header-log", "staged-series", "inspect-before-copying", "paper-schedule"]),
    tradeoff: investigativeText("PRR fee option tradeoff"),
    citedRuleRefs: z.array(ref).max(12)
  }).strict()).max(24).default([]),
  feeOrStallingSignals: z.array(investigativeText("PRR negotiation fee or stalling signal")).max(24),
  unresolvedQuestions: z.array(investigativeText("PRR negotiation unresolved question")).max(24),
  legalPressureNotes: z.array(investigativeText("PRR negotiation legal-pressure review note")).max(24).default([]),
  feeAuditRef: hash.optional(),
  costStrategy: z.object({
    recommendation: z.enum(["native-electronic", "native-trough", "two-stage-header-log", "staged-series", "inspect-before-copying", "paper-schedule"]).optional(),
    rejected: z.array(investigativeText("rejected production")).max(12).default([]),
    tradeoff: investigativeText("cost strategy tradeoff"),
    citedRuleRefs: z.array(ref).max(12)
  }).strict(),
  rounds: z.array(z.object({
    correspondenceId: id("corr_"),
    posture: z.enum([
      "request", "acknowledgment", "vague-delay", "fee-quote", "narrowing-offer", "exemption-claim",
      "precondition", "refusal", "production", "contractor-deflection", "device-denial", "format-pivot",
      "deadline-extension", "clarification"
    ]),
    evidenceRefs: z.array(ref).max(24)
  }).strict()).max(24).default([]),
  impasse: z.boolean().default(false),
  enforcementOptions: z.array(z.object({
    optionId: id("enf_"),
    label: investigativeText("enforcement option label"),
    filingBlocked: z.literal(true),
    externalEffect: z.literal("none")
  }).strict()).max(12).default([]),
  oversightOffices: z.array(z.object({
    officeId: id("office_"),
    name: investigativeText("oversight office name"),
    contactByAgent: z.literal(false)
  }).strict()).max(12).default([]),
  passageCitations: corpusPassageCitationsSchema("PRR negotiation passage")
}).strict();

const evidenceTriageClassifyOutputSchema = z.object({
  dossierSummary: shortSafeText("evidence triage dossier summary"),
  safeSummaries: z.array(shortSafeText("evidence triage safe summary")).max(24),
  governanceFlags: z.array(z.object({
    evidenceId: id("ev_"), tag: shortSafeText("governance flag tag"), confidence: z.number().min(0).max(1), rationale: shortSafeText("governance flag rationale")
  }).strict()).max(24),
  duplicateGroups: z.array(z.object({
    groupId: id("dup_"), evidenceIds: z.array(id("ev_")).min(1).max(24), rationale: shortSafeText("duplicate group rationale")
  }).strict()).max(24),
  evidenceGaps: z.array(shortSafeText("evidence gap")).max(24),
  assertionCandidates: z.array(z.object({
    candidateId: id("cand_"), evidenceId: id("ev_"), predicate: shortSafeText("assertion candidate predicate"), confidence: z.number().min(0).max(1), rationale: shortSafeText("assertion candidate rationale")
  }).strict()).max(24),
  requestProviderParseApproval: z.boolean(), requestGovernanceReview: z.boolean(), requestQuarantineReview: z.boolean(), requestAssertionProposalReview: z.boolean()
}).strict();

const timelineBuilderSourcedTimelineOutputSchema = z.object({
  timelineItems: z.array(z.object({
    itemId: id("timeline_"), date: normalizedDate.optional(), dateRange: z.object({ start: normalizedDate, end: normalizedDate }).strict().optional(),
    rangeEndpointRefs: z.object({
      start: ref, end: ref, kind: z.enum(["occurred", "published"]),
      proposalEventId: id("evt_"), acceptedEventId: id("evt_")
    }).strict().optional(),
    precision: z.enum(["year", "month", "day", "range", "unknown"]), evidenceRefs: z.array(ref).max(24), assertionRefs: z.array(ref).max(24), prrEventRefs: z.array(ref).max(24),
    contentHashRefs: z.array(hash).min(1).max(24), summary: shortSafeText("timeline item summary"),
    uncertaintyCategories: z.array(z.enum(["date-uncertain", "source-conflict", "incomplete-source", "inference-required"])).max(8),
    uncertaintyNotes: z.array(shortSafeText("timeline uncertainty note")).max(12),
    uncertaintySourceRefs: z.array(ref).max(24),
    passageCitations: corpusPassageCitationsSchema("timeline passage")
  }).strict().superRefine((value, ctx) => {
    checkSourcedNarrative(value.summary, "timeline item summary", ctx, ["summary"], value.assertionRefs);
    value.uncertaintyNotes.forEach((text, index) =>
      checkSourcedNarrative(text, "timeline uncertainty note", ctx, ["uncertaintyNotes", index], value.assertionRefs));
    if ((value.date === undefined) === (value.dateRange === undefined)) {
      ctx.addIssue({ code: "custom", message: "timeline item requires exactly one date or date range" });
    }
    if (value.date !== undefined && timelineDatePrecision(value.date) !== value.precision) {
      ctx.addIssue({ code: "custom", message: "timeline date precision must match its normalized date" });
    }
    if (value.dateRange !== undefined) {
      if (value.precision !== "range") {
        ctx.addIssue({ code: "custom", message: "timeline date range requires range precision" });
      }
      if (!knowledgeTimeSchema.safeParse({ ...value.dateRange, uncertain: false }).success) {
        ctx.addIssue({ code: "custom", message: "timeline date range must be ordered" });
      }
    }
    if (value.rangeEndpointRefs !== undefined && value.dateRange === undefined) {
      ctx.addIssue({ code: "custom", message: "timeline range endpoint refs require a date range" });
    }
    if (value.rangeEndpointRefs === undefined && value.evidenceRefs.length + value.assertionRefs.length + value.prrEventRefs.length === 0) ctx.addIssue({ code: "custom", message: "timeline item requires at least one source ref" });
    if (value.uncertaintyCategories.length > 0 && (value.uncertaintyNotes.length === 0 || value.uncertaintySourceRefs.length === 0)) {
      ctx.addIssue({ code: "custom", message: "timeline uncertainty requires notes and exact source refs" });
    }
  })).max(100),
  omissionReasons: z.array(sourcedNarrativeText("timeline omission reason")).max(24),
  omittedSources: z.array(z.object({ sourceRef: ref, reason: sourcedNarrativeText("timeline omitted-source reason") }).strict()).max(24),
  unresolvedPrompts: z.array(shortSafeText("timeline unresolved prompt").superRefine((value, ctx) => {
    if (!sourcedAdvisoryDenial.test(value)) checkSourcedNarrative(value, "timeline unresolved prompt", ctx);
  })).max(24)
}).strict();

const contradictionFinderCandidatesOutputSchema = z.object({
  candidates: z.array(z.object({
    candidateId: id("contradiction_"), comparedSourceRefs: z.array(ref).min(2).max(24), evidenceIds: z.array(id("ev_")).max(24), evidenceContentHashes: z.array(hash).max(24), assertionIds: z.array(ref).max(24), timelineItemIds: z.array(id("timeline_")).max(24),
    prrEventRefs: z.array(ref).max(24), category: z.enum(["direct-conflict", "timeline-conflict", "attribution-conflict", "quantitative-conflict", "scope-conflict"]),
    confidence: z.number().min(0).max(1), confidenceCaveat: shortSafeText("contradiction confidence caveat"), rationale: shortSafeText("contradiction rationale"),
    uncertaintyRefs: z.array(ref).max(24), alternativeExplanations: z.array(shortSafeText("alternative explanation")).min(1).max(12),
    requestedFollowupEvidence: z.array(shortSafeText("requested follow-up evidence")).min(1).max(24),
    requiredReviewerAction: z.enum(["review", "request-evidence", "request-claim-link-review"]),
    passageCitations: corpusPassageCitationsSchema("contradiction passage")
  }).strict().superRefine((value, ctx) => {
    checkSourcedNarrative(value.rationale, "contradiction rationale", ctx, ["rationale"], value.assertionIds);
    checkSourcedNarrative(value.confidenceCaveat, "contradiction confidence caveat", ctx, ["confidenceCaveat"], value.assertionIds);
    value.alternativeExplanations.forEach((text, index) =>
      checkSourcedNarrative(text, "alternative explanation", ctx, ["alternativeExplanations", index], value.assertionIds));
    value.requestedFollowupEvidence.forEach((text, index) =>
      checkSourcedNarrative(text, "requested follow-up evidence", ctx, ["requestedFollowupEvidence", index], value.assertionIds));
    if (new Set(value.comparedSourceRefs).size < 2) {
      ctx.addIssue({ code: "custom", message: "contradiction candidate requires two distinct exact source refs" });
    }
  })).max(48)
}).strict();

const investigationPlannerNextStepsOutputSchema = z.object({
  planSummary: investigativeText("investigation plan summary"), objectiveRefs: z.array(ref).max(24), gapIds: z.array(ref).max(24),
  prioritizedGaps: z.array(z.object({
    gapId: ref,
    priority: z.enum(["critical", "high", "medium", "low"]),
    linkedEvidenceRefs: z.array(ref).max(24),
    timelineRefs: z.array(ref).max(24),
    contradictionRefs: z.array(ref).max(24),
    rationale: investigativeText("investigation gap priority rationale"),
    hypothesis: optionalInvestigativeText("investigation gap hypothesis"),
    confirmingChanges: optionalInvestigativeText("investigation gap confirming change"),
    falsifyingChanges: optionalInvestigativeText("investigation gap falsifying change"),
    custodian: optionalInvestigativeText("investigation gap custodian"),
    recordSystem: optionalInvestigativeText("investigation gap record system"),
    dependencyRefs: z.array(ref).max(24)
  }).strict()).max(24).default([]),
  taskCandidates: z.array(z.object({ taskId: id("task_"), summary: investigativeText("task candidate summary"), priorityRationale: investigativeText("task candidate priority rationale"), linkedRefs: z.array(ref).max(24), approvalRequirements: z.array(z.enum(["human-review", "external-message-send", "provider-byte-transfer", "legal-escalation", "export-or-publication"])).max(8) }).strict()).max(24),
  prrDrafts: z.array(z.object({
    draftId: id("draft_"),
    addressee: investigativeText("PRR draft addressee"),
    body: investigativeText("PRR draft body"),
    citedRuleRefs: z.array(ref).max(24),
    evidenceRefs: z.array(ref).max(24),
    status: z.literal("draft-for-human-review"),
    externalEffect: z.literal("none")
  }).strict()).max(12).default([]),
  safeNextSteps: z.array(investigativeText("investigation safe next step")).max(24).default([]),
  researchActions: z.array(z.object({
    actionId: id("research_"),
    summary: investigativeText("research action summary"),
    evidenceRefs: z.array(ref).max(24)
  }).strict()).max(24).default([]),
  contentHashRefs: z.array(hash).max(24).default([]),
  claims: z.array(z.object({
    claimId: id("claim_"),
    statement: investigativeText("investigation claim statement"),
    passageId: safeText("investigation claim passage identifier", 200),
    quote: safeText("investigation claim quote", 2_000),
    startUtf16: z.number().int().nonnegative().optional()
  }).strict()).max(24).default([])
}).strict();

const reportBuilderPacketDraftOutputSchema = z.object({
  reportPacketId: id("packet_"), outlineRefs: z.array(ref).max(24), draftSectionRefs: z.array(ref).max(48), citationMapRefs: z.array(ref).max(24), includedEvidenceIds: z.array(id("ev_")).max(200), excludedEvidenceIds: z.array(id("ev_")).max(200),
  governancePolicyRefs: z.array(ref).max(24), sensitiveOptInRequirements: z.array(shortSafeText("sensitive opt-in requirement")).max(24), legalReviewFlags: z.array(shortSafeText("legal review flag")).max(24), exportPublicationApprovalRefs: z.array(ref).max(24), packetSummary: shortSafeText("report packet summary"),
  passageCitations: corpusPassageCitationsSchema("report passage")
}).strict();

export type PrrNegotiationReviewOutput = z.infer<typeof prrNegotiationReviewOutputSchema>;
export type EvidenceTriageClassifyOutput = z.infer<typeof evidenceTriageClassifyOutputSchema>;
export type TimelineBuilderSourcedTimelineOutput = z.infer<typeof timelineBuilderSourcedTimelineOutputSchema>;
export type ContradictionFinderCandidatesOutput = z.infer<typeof contradictionFinderCandidatesOutputSchema>;
export type InvestigationPlannerNextStepsOutput = z.infer<typeof investigationPlannerNextStepsOutputSchema>;
export type ReportBuilderPacketDraftOutput = z.infer<typeof reportBuilderPacketDraftOutputSchema>;

export type ProductionSpecialistProviderOutput =
  | { readonly runType: "prr-negotiation"; readonly value: PrrNegotiationReviewOutput }
  | { readonly runType: "evidence-triage"; readonly value: EvidenceTriageClassifyOutput }
  | { readonly runType: "timeline-builder"; readonly value: TimelineBuilderSourcedTimelineOutput }
  | { readonly runType: "contradiction-finder"; readonly value: ContradictionFinderCandidatesOutput }
  | { readonly runType: "investigation-planner"; readonly value: InvestigationPlannerNextStepsOutput }
  | { readonly runType: "report-builder"; readonly value: ReportBuilderPacketDraftOutput };

export function validateProductionSpecialistProviderOutput(input: { readonly runType: ProductionRunType; readonly value: unknown }): ProductionSpecialistProviderOutput {
  const envelope = normalizeProviderOutputEnvelope(input);

  switch (envelope.runType) {
    case "prr-negotiation": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(prrNegotiationReviewOutputSchema, envelope.value) });
    case "evidence-triage": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(evidenceTriageClassifyOutputSchema, envelope.value) });
    case "timeline-builder": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(timelineBuilderSourcedTimelineOutputSchema, envelope.value) });
    case "contradiction-finder": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(contradictionFinderCandidatesOutputSchema, envelope.value) });
    case "investigation-planner": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(investigationPlannerNextStepsOutputSchema, envelope.value) });
    case "report-builder": return deepFreeze({ runType: envelope.runType, value: parseProviderOutput(reportBuilderPacketDraftOutputSchema, envelope.value) });
    default: throw new Error("Unsupported production specialist run type.");
  }
}

function parseProviderOutput<T>(schema: z.ZodType<T>, value: unknown): T {
  return schema.parse(value);
}

function normalizeProviderOutputEnvelope(input: unknown): { readonly runType: unknown; readonly value: unknown } {
  const normalized = normalizeProviderOutputJsonValue(input, "$", new WeakSet<object>());
  if (normalized === null || Array.isArray(normalized) || typeof normalized !== "object") {
    throw new Error("$ must be JSON DTO-safe.");
  }

  const envelope = normalized as Record<string, unknown>;
  if (Object.keys(envelope).length !== 2 || !("runType" in envelope) || !("value" in envelope)) {
    throw new Error("$ must be JSON DTO-safe.");
  }

  return { runType: envelope.runType, value: envelope.value };
}

function normalizeProviderOutputJsonValue(value: unknown, path: string, seen: WeakSet<object>): unknown {
  if (value === null) {
    return null;
  }

  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`${path} must be JSON DTO-safe.`);
      }
      return value;
    case "object":
      return Array.isArray(value)
        ? normalizeProviderOutputJsonArray(value, path, seen)
        : normalizeProviderOutputJsonObject(value, path, seen);
    default:
      throw new Error(`${path} must be JSON DTO-safe.`);
  }
}

function normalizeProviderOutputJsonArray(value: readonly unknown[], path: string, seen: WeakSet<object>): unknown[] {
  if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${path} must be JSON DTO-safe.`);
  }
  if (seen.has(value)) {
    throw new Error(`${path} must be JSON DTO-safe.`);
  }

  seen.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
    const lengthDescriptor = descriptors.length;
    const length = lengthDescriptor !== undefined && "value" in lengthDescriptor
      ? lengthDescriptor.value
      : undefined;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
      throw new Error(`${path} must be JSON DTO-safe.`);
    }

    const items: unknown[] = new Array(length);
    let itemCount = 0;
    for (const key of Object.keys(descriptors)) {
      if (key === "length") {
        continue;
      }
      if (!isCanonicalArrayIndexKey(key)) {
        throw new Error(`${path} must be JSON DTO-safe.`);
      }

      const descriptor = descriptors[key];
      const index = Number(key);
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor) || index >= length) {
        throw new Error(`${path} must be JSON DTO-safe.`);
      }
      items[index] = normalizeProviderOutputJsonValue(descriptor.value, `${path}[${index}]`, seen);
      itemCount += 1;
    }
    if (itemCount !== length) {
      throw new Error(`${path} must be JSON DTO-safe.`);
    }

    return items;
  } finally {
    seen.delete(value);
  }
}

function normalizeProviderOutputJsonObject(value: object, path: string, seen: WeakSet<object>): Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  if ((prototype !== Object.prototype && prototype !== null) || Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(`${path} must be JSON DTO-safe.`);
  }
  if (seen.has(value)) {
    throw new Error(`${path} must be JSON DTO-safe.`);
  }

  seen.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const normalized = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(descriptors)) {
      const descriptor = descriptors[key];
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        throw new Error(`${path} must be JSON DTO-safe.`);
      }
      normalized[key] = normalizeProviderOutputJsonValue(descriptor.value, `${path}.${key}`, seen);
    }
    return normalized;
  } finally {
    seen.delete(value);
  }
}

function isCanonicalArrayIndexKey(key: string): boolean {
  if (!/^(0|[1-9][0-9]*)$/.test(key)) {
    return false;
  }
  const index = Number(key);
  return Number.isSafeInteger(index) && index < 2 ** 32 - 1;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return value;
  }

  seen.add(value);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ("value" in descriptor) {
      deepFreeze(descriptor.value, seen);
    }
  }
  return Object.freeze(value);
}
