/**
 * "Talk to a Friend": scenarios, reply intentions and message types
 * (shared by the browser and the server).
 */

export type FriendMode = "talk" | "coach";

export type FriendScenario = {
  id: string;
  label: string;
  emoji: string;
  /** Who the AI plays (always an AI practice partner, never a real person). */
  partner: string;
  /** The scene for the AI. */
  scene: string;
};

export type FriendGroup = { id: string; label: string; emoji: string; hint: string; scenarios: FriendScenario[] };

/** Sam = the default friend. Role-play partners have their own names. */
export const FRIEND_NAME = "Sam";

export const FRIEND_GROUPS: FriendGroup[] = [
  {
    id: "college",
    label: "College friends",
    emoji: "🎓",
    hint: "Classmates, plans, campus life",
    scenarios: [
      { id: "new-classmate", label: "Meeting a new classmate", emoji: "👋", partner: "Sam", scene: "Sam is a new classmate sitting next to the user on the first day of a course. They have never talked before." },
      { id: "after-class", label: "After class with a friend", emoji: "🎒", partner: "Sam", scene: "Sam is the user's college friend. Class just ended and they are walking out together." },
      { id: "group-chat", label: "Joining a group conversation", emoji: "👥", partner: "Sam", scene: "Sam and two other students (you can mention them: Aisha and Rohan) are chatting in the canteen. The user walks up and wants to join in. You speak for Sam, and sometimes briefly report what the others say." },
      { id: "exams", label: "Assignments, exams & hobbies", emoji: "📚", partner: "Sam", scene: "Sam is the user's college friend. They talk about assignments, exams, hobbies and campus life." },
      { id: "make-plans", label: "Making plans (coffee, movie)", emoji: "☕", partner: "Sam", scene: "Sam is the user's college friend. The user wants to make plans for lunch, coffee, a movie or an outing." },
      { id: "stranger", label: "Talking to someone new", emoji: "🙂", partner: "Sam", scene: "Sam is a student the user does not know well (they share one class). The user wants to start a conversation." },
      { id: "no-silence", label: "Keeping a chat going", emoji: "💬", partner: "Sam", scene: "Sam is a friendly but slightly quiet classmate. The user practises keeping a conversation going without awkward silence. Give short answers sometimes, so the user practises asking follow-up questions." },
    ],
  },
  {
    id: "first-meeting",
    label: "First time meeting a girl",
    emoji: "🌸",
    hint: "Friendly, respectful first conversations",
    scenarios: [
      { id: "introduce", label: "Introducing myself", emoji: "🤝", partner: "Priya", scene: "Priya is a student the user meets for the first time at a college event. The user wants to introduce themselves naturally." },
      { id: "interests", label: "Hobbies, music & movies", emoji: "🎵", partner: "Priya", scene: "Priya and the user met a few minutes ago at a friend's birthday. They talk about college, hobbies, music and movies." },
      { id: "follow-up", label: "Asking good follow-up questions", emoji: "❓", partner: "Priya", scene: "Priya is someone the user just met at a library study group. The user practises thoughtful follow-up questions. Share interesting details so the user has something to ask about." },
      { id: "compliment", label: "Giving a respectful compliment", emoji: "✨", partner: "Priya", scene: "Priya just gave a short talk at a college club meeting. The user wants to give a sincere, respectful compliment (about her talk, ideas or effort) and start a conversation." },
      { id: "nervous", label: "I feel nervous", emoji: "😅", partner: "Priya", scene: "Priya is friendly and easy-going. The user feels nervous talking to her at a café near college. Be patient and kind; nervous moments are normal." },
      { id: "meet-again", label: "Ending well / meeting again", emoji: "📅", partner: "Priya", scene: "Priya and the user had a nice chat after a college workshop. Now the conversation is ending. The user wants to end politely and maybe ask if she would like to meet again, with no pressure. Answer in a realistic way (a friendly yes, or a polite 'maybe another time')." },
    ],
  },
  {
    id: "romantic",
    label: "Girlfriend & romance",
    emoji: "💞",
    hint: "Honest, kind communication",
    scenarios: [
      { id: "sweet-chat", label: "A sweet, casual chat", emoji: "😊", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. It is evening and they are chatting casually about their day." },
      { id: "affection", label: "Sending affectionate messages", emoji: "💌", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play, chatting by text message. The user wants to say affectionate things naturally." },
      { id: "feelings", label: "Talking about feelings", emoji: "💭", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. The user wants to express love, appreciation and feelings honestly." },
      { id: "plan-date", label: "Planning a date", emoji: "🍝", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. They are planning a date for the weekend." },
      { id: "upset", label: "She feels upset", emoji: "🫂", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. She had a bad day and feels upset and a bit quiet. The user practises listening and responding with care." },
      { id: "apologize", label: "Apologising sincerely", emoji: "🙏", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. The user forgot an important plan with her yesterday and she feels hurt. The user wants to apologise sincerely." },
      { id: "misunderstanding", label: "A misunderstanding", emoji: "🧩", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. She misunderstood a message the user sent. They talk it through calmly." },
      { id: "boundaries", label: "Needs & boundaries", emoji: "🧭", partner: "Riya", scene: "Riya plays the user's girlfriend in a practice role-play. The user wants to express a need or boundary (for example, needing time to study, or how often to call) kindly and clearly." },
    ],
  },
  {
    id: "friendship",
    label: "Everyday friendship",
    emoji: "🤗",
    hint: "Check-ins, stories, humour",
    scenarios: [
      { id: "check-in", label: "Checking in with a friend", emoji: "📱", partner: "Sam", scene: "Sam is the user's good friend. They have not talked for a week. The user checks in." },
      { id: "funny", label: "Funny, light chat", emoji: "😂", partner: "Sam", scene: "Sam is the user's funny friend. Keep it light, playful and full of friendly humour." },
      { id: "weekend", label: "Weekend plans", emoji: "🌴", partner: "Sam", scene: "Sam is the user's friend. They talk about weekend plans." },
      { id: "stories", label: "Sharing a story", emoji: "📖", partner: "Sam", scene: "Sam is the user's friend. The user wants to tell a story about something that happened. React like a good listener." },
      { id: "reply-messages", label: "Replying to messages", emoji: "✉️", partner: "Sam", scene: "Sam is the user's friend chatting by text message (short, casual messages)." },
      { id: "reconnect", label: "Reconnecting with an old friend", emoji: "🔄", partner: "Sam", scene: "Sam is the user's old school friend. They have not talked for two years." },
      { id: "new-friends", label: "Making a new friend", emoji: "🌱", partner: "Sam", scene: "Sam just moved to the user's city and joined the same gym. They meet for the second time." },
      { id: "disagree", label: "Handling a disagreement", emoji: "⚖️", partner: "Sam", scene: "Sam is the user's friend. They disagree about something small (which movie to watch, or a plan). The user practises disagreeing politely." },
      { id: "awkward", label: "Leaving an awkward chat", emoji: "🚪", partner: "Sam", scene: "Sam is an acquaintance who talks a lot at a bus stop. The user wants to end the conversation politely." },
    ],
  },
  {
    id: "emotions",
    label: "Emotions & real life",
    emoji: "💛",
    hint: "Find words for how you feel",
    scenarios: [
      { id: "shy", label: "Nervous or shy", emoji: "😳", partner: "Sam", scene: "Sam is the user's caring friend. The user feels nervous or shy today and wants to talk about it." },
      { id: "happy", label: "Excited or happy", emoji: "🥳", partner: "Sam", scene: "Sam is the user's friend. The user has happy or exciting news to share." },
      { id: "sad", label: "Sad or disappointed", emoji: "😔", partner: "Sam", scene: "Sam is the user's caring friend. The user feels sad or disappointed about something." },
      { id: "lonely", label: "Feeling lonely", emoji: "🌧️", partner: "Sam", scene: "Sam is the user's caring friend. The user feels lonely and wants someone to talk to." },
      { id: "embarrassed", label: "Embarrassed", emoji: "🙈", partner: "Sam", scene: "Sam is the user's friend. Something embarrassing happened to the user." },
      { id: "angry", label: "Angry or frustrated", emoji: "😤", partner: "Sam", scene: "Sam is the user's calm friend. The user feels angry or frustrated and wants to express it in words." },
      { id: "confused", label: "Confused about a relationship", emoji: "🤔", partner: "Sam", scene: "Sam is the user's trusted friend. The user feels confused about a friendship or relationship." },
      { id: "rejection", label: "Afraid of rejection", emoji: "🫣", partner: "Sam", scene: "Sam is the user's supportive friend. The user is afraid of rejection (asking someone out, a job, joining a group)." },
      { id: "express", label: "I don't know how to say it", emoji: "🗝️", partner: "Sam", scene: "Sam is the user's patient friend. The user is unsure how to express their feelings and wants help finding words." },
    ],
  },
  {
    id: "professional",
    label: "Professional & public",
    emoji: "💼",
    hint: "Events, colleagues, networking",
    scenarios: [
      { id: "introduce-self", label: "Introducing myself", emoji: "🙋", partner: "Sam", scene: "Sam is someone the user meets at a workshop. The user introduces themselves." },
      { id: "event", label: "Small talk at an event", emoji: "🥂", partner: "Sam", scene: "Sam is a guest at a tech meetup, standing near the snacks. Light small talk." },
      { id: "colleague", label: "Talking to a colleague", emoji: "🧑‍💻", partner: "Sam", scene: "Sam is the user's colleague at work. They chat during a break." },
      { id: "networking", label: "Networking", emoji: "🔗", partner: "Sam", scene: "Sam works at a company the user is interested in. They meet at a career fair." },
      { id: "interview-confidence", label: "Confident in interviews", emoji: "💪", partner: "Sam", scene: "Sam is a friendly interviewer doing a relaxed first chat with the user. Focus on confident, clear communication, not hard questions." },
      { id: "ask-help", label: "Asking for help", emoji: "🆘", partner: "Sam", scene: "Sam is a senior colleague. The user needs to ask for help with a task." },
      { id: "opinion", label: "Giving my opinion politely", emoji: "🗣️", partner: "Sam", scene: "Sam is a teammate in a meeting. The user wants to share and explain an opinion politely, even when it is different." },
    ],
  },
];

export const ALL_SCENARIOS = FRIEND_GROUPS.flatMap((g) => g.scenarios.map((s) => ({ ...s, group: g.id })));

export function findScenario(id: string) {
  return ALL_SCENARIOS.find((s) => s.id === id) ?? null;
}

/** "Help me reply": what I want my reply to sound like. */
export const INTENTIONS = [
  { id: "friendly", label: "Friendly", emoji: "😊" },
  { id: "funny", label: "Funny", emoji: "😄" },
  { id: "confident", label: "Confident", emoji: "💪" },
  { id: "sweet", label: "Sweet", emoji: "🍬" },
  { id: "caring", label: "Caring", emoji: "🤲" },
  { id: "romantic", label: "Romantic", emoji: "💖" },
  { id: "apologetic", label: "Apologetic", emoji: "🙏" },
  { id: "polite", label: "Polite", emoji: "🎩" },
  { id: "casual", label: "Casual", emoji: "😎" },
  { id: "curious", label: "Curious", emoji: "🧐" },
] as const;
export type Intention = (typeof INTENTIONS)[number]["id"];

/** Practise mode: short coaching under my message. */
export type FriendCoach = {
  /** What I communicated well. */
  well: string;
  /** A more natural version of my message ("" if it was already natural). */
  natural: string;
  /** One useful expression to learn. */
  expression: string;
  /** One idea to keep the conversation going. */
  next: string;
};

export type FriendMessage = {
  role: "user" | "assistant" | "note";
  text: string;
  /** true if I spoke it. */
  voice?: boolean;
  coach?: FriendCoach;
  /** Who spoke (assistant messages: the partner's name). */
  name?: string;
  at: string;
};

export type FriendSummary = {
  summary: string;
  went_well: string[];
  practise: string[];
  phrases: { phrase: string; meaning: string }[];
};

/** Longest chat we keep in one conversation (a very long talk; then "continue in a new chat"). */
export const MAX_FRIEND_MESSAGES = 400;
/** How many recent messages the AI sees (enough to remember the chat, still fast and cheap). */
export const FRIEND_CONTEXT_MESSAGES = 30;
