import { getAllLessons, getLesson } from "./curriculum.js";
import { COURT_ZONES, getLessonProgress, recordAttempt, recordPage, recordPractice } from "./progress.js?v=27";

export const stickers = {
  "court-orientation": { id: "court-explorer", title: "Court Explorer", asset: "assets/stickers/court-explorer.png" },
  "ready-position": { id: "ready-set", title: "Ready, Set", asset: "assets/stickers/ready-set.png" },
  "serve-placement": { id: "serve-compass", title: "Serve Compass", asset: "assets/stickers/serve-compass.png" },
  "opening-rally": { id: "rally-rhythm", title: "Rally Rhythm", asset: "assets/stickers/rally-rhythm.png" },
  "doubles-scoring": { id: "score-caller", title: "Score Caller", asset: "assets/stickers/score-caller.png" },
  "third-shot-choice": { id: "soft-touch", title: "Soft Touch", asset: "assets/stickers/soft-touch.png" },
  "open-play": { id: "open-play-pal", title: "Open-play Pal", asset: "assets/stickers/open-play-pal.png" },
};

const diagnosticIds = ["serve", "rally", "score", "control", "pressure"];

function completePage(progress, lessonId, pageId) {
  const lesson = getLesson(lessonId);
  const page = lesson?.pages?.find((item) => item.id === pageId);
  if (!page) throw new Error("Unknown lesson page");
  const entry = getLessonProgress(progress, lessonId);
  const wasComplete = entry.conceptUnderstood;
  recordPage(progress, lessonId, pageId, { required: page.required !== false });
  const complete = lesson.pages.filter((item) => item.required !== false).every((item) => entry.requiredPages.includes(item.id));
  let sticker = null;
  if (complete && !wasComplete) {
    entry.conceptUnderstood = true;
    const award = stickers[lessonId];
    if (award && !progress.earnedStickers.includes(award.id)) {
      progress.earnedStickers.push(award.id);
      sticker = award;
    }
  }
  return { sticker, completed: !wasComplete && entry.conceptUnderstood };
}

function completeCourtLabGate(progress) {
  if (!Object.values(COURT_ZONES).every((zone) => progress.courtVisited.includes(zone)) || !progress.courtKnowledgePassed || progress.courtExplored) return null;
  progress.courtExplored = true;
  const awards = [];
  for (const lesson of getAllLessons()) {
    for (const page of lesson.pages || []) {
      if (page.activity?.kind === "court-lab") awards.push(completePage(progress, lesson.id, page.id));
    }
  }
  const sticker = stickers["court-orientation"];
  if (!progress.earnedStickers.includes(sticker.id)) {
    progress.earnedStickers.push(sticker.id);
    return sticker;
  }
  return awards.find((result) => result.sticker)?.sticker || null;
}

// The repository invokes this synchronously on the latest transactional copy.
export function applyProgressAction(progress, action) {
  switch (action.type) {
    case "set-entry":
      progress.entryRouteId = action.entry;
      progress.activePlaylistId = action.entry === "first-game-essentials" ? action.entry : null;
      progress.placementAnswers = {};
      progress.diagnosticAnswers = {};
      return null;
    case "placement-restart":
      progress.entryRouteId = null;
      progress.activePlaylistId = null;
      progress.placementAnswers = {};
      progress.diagnosticAnswers = {};
      return null;
    case "diagnostic-answer":
      progress.diagnosticAnswers[action.question] = action.value;
      if (diagnosticIds.every((id) => Object.hasOwn(progress.diagnosticAnswers, id))) {
        const score = diagnosticIds.reduce((sum, id) => sum + Number(progress.diagnosticAnswers[id] || 0), 0);
        progress.placementAnswers.recommendedUnit = score >= 7 ? 6 : 4;
      }
      return null;
    case "page-complete":
      return completePage(progress, action.lessonId, action.pageId);
    case "page-answer":
      recordAttempt(progress, action.lessonId, action.activityId, action.correct);
      return action.correct ? completePage(progress, action.lessonId, action.pageId) : null;
    case "practice-log":
      return recordPractice(progress, action.lessonId, action.mode, action.at);
    case "court-zone":
      if (!progress.courtVisited.includes(action.category)) progress.courtVisited.push(action.category);
      return null;
    case "court-check-answer":
      recordAttempt(progress, "court-orientation", "court-map-check", action.correct);
      if (!action.correct) return null;
      progress.courtKnowledgePassed = true;
      return completeCourtLabGate(progress);
    default:
      throw new Error(`Unknown progress action: ${action.type}`);
  }
}
