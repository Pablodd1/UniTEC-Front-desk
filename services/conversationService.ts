// @ts-nocheck
import { getPrivacyMode } from './firestoreService';
import { db } from '../firebase';
import { collection, addDoc, getDocs, doc, updateDoc, query, orderBy, onSnapshot, getDoc, where, serverTimestamp, setDoc, increment, arrayUnion, arrayRemove } from 'firebase/firestore';



// ── Normalización de fechas ──────────────────────────────────────────────────────────────────────
// El bot escribe algunos `timestamp` como Timestamp de Firestore ({type, seconds, nanoseconds}) y
// otros como texto ISO. Si un objeto llega a JSX, React lanza "Objects are not valid as a React
// child" (#31) y la vista se cae. Aquí se normaliza TODO en el borde, antes de entrar a la UI.
const toIso = (v: any): string => {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString();
  if (typeof v === 'object') {
    try { if (typeof v.toDate === 'function') { const d = v.toDate(); return d instanceof Date && !isNaN(d.getTime()) ? d.toISOString() : ''; } } catch {}
    const secs = v.seconds ?? v._seconds;
    if (typeof secs === 'number') { const d = new Date(secs * 1000); return isNaN(d.getTime()) ? '' : d.toISOString(); }
  }
  if (typeof v === 'number') { const d = new Date(v); return isNaN(d.getTime()) ? '' : d.toISOString(); }
  return '';
};

const normalizeMessage = (m: any, id?: string) => ({
  ...m,
  id: m?.id || id || '',
  text: typeof m?.text === 'string' ? m.text : (m?.text == null ? '' : String(m.text)),
  timestamp: toIso(m?.timestamp) || new Date(0).toISOString(),
});

const normalizeSessionFields = (s: any) => ({
  ...s,
  createdAt: toIso(s?.createdAt) || '',
  lastUpdated: toIso(s?.lastUpdated) || '',
  firstUserMessageAt: toIso(s?.firstUserMessageAt) || null,
  humanAssignedAt: toIso(s?.humanAssignedAt) || undefined,
  escalatedAt: toIso(s?.escalatedAt) || undefined,
  dispositionRequiredAt: toIso(s?.dispositionRequiredAt) || undefined,
});

// --- OFFLINE-FIRST / FIREBASE API SUSPENSION RESILIENCY FALLBACK SYSTEM ---
const getLocalSessions = (): ConversationSession[] => {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem('unitec_conversations_fallback');
    if (!raw || raw === '[]') return [];
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
};

const saveLocalSessions = (sessions: ConversationSession[]) => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem('unitec_conversations_fallback', JSON.stringify(sessions));
  } catch (e) {}
};

const getLocalInterventions = (): InterventionRequest[] => {
  if (typeof window === 'undefined') return [];
  try {
    return JSON.parse(window.localStorage.getItem('unitec_interventions_fallback') || '[]');
  } catch (e) {
    return [];
  }
};

const saveLocalInterventions = (ints: InterventionRequest[]) => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem('unitec_interventions_fallback', JSON.stringify(ints));
  } catch (e) {}
};


// PRIVACY MODE: Set to true to disable all Firestore chat saving
// This ensures user conversations are NOT stored unless explicitly enabled


const logPrivacy = (action: string) => {
  if (getPrivacyMode()) {
    console.log(`[PRIVACY] Blocked: ${action} - Chat data not saved (privacy mode enabled)`);
  }
};

export interface ConversationMessage {
  id: string;
  role: 'user' | 'model' | 'staff';
  text: string;
  timestamp: string;
  isStaff?: boolean;
  staffName?: string;
  sentiment?: 'positive' | 'neutral' | 'negative';
  intent?: string;
  entities?: string[];
}

export interface ConversationSession {
  id: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  // 'abandoned_at_greeting' = left after seeing only the greeting (0 user messages)
  // 'abandoned' = left mid-flow (had at least 1 user message but did not complete)
  // 'resolved' = closed by staff (terminal). It leaves the alert queue; a new customer message
  // reactivates the session to 'active', exactly as 'completed' already does.
  status: 'active' | 'human_requested' | 'human_assigned' | 'resolved' | 'completed' | 'abandoned' | 'abandoned_at_greeting';
  brandId: 'unitec' | 'building';
  language: 'en' | 'es';
  messages?: ConversationMessage[];
  createdAt: string;
  lastUpdated: string;
  lastMessage?: string;
  assignedTo?: string;
  assignedToName?: string;
  intentCategory?: string;
  sentimentScore?: number;
  topics: string[];
  duration?: number;
  source: 'web' | 'website' | 'phone' | 'whatsapp';
  userAgent?: string;
  ipAddress?: string;
  referrer?: string;
  pageUrl?: string;
  location?: string;
  country?: string;
  city?: string;
  campaign?: string;
  timeOnSite?: number;
  visitCount?: number;
  // Timestamp when the FIRST user (non-bot) message was received
  firstUserMessageAt?: string;
  // Granular flow stage for funnel analysis
  flowStage?: 'greeted' | 'engaging' | 'lead_captured' | 'completed';
  // UI interaction count (button clicks, menu selections)
  uiInteractions?: number;
  extractedData?: {
    name?: string;
    email?: string;
    phone?: string;
    company?: string;
    projectType?: string;
    budget?: string;
    timeline?: string;
    profession?: string;
  };
  analytics?: {
    messageCount: number;
    userMessageCount: number;
    avgResponseTime: number;
    escalationCount: number;
    productMentions: string[];
    staffInteractions: number;
  };
  tags?: string[];
  notes?: Array<{
    text: string;
    staffId: string;
    staffName: string;
    timestamp: string;
  }>;
}

export interface StaffMember {
  id: string;
  name: string;
  email: string;
  phone?: string;
  role: 'admin' | 'sales' | 'support';
  status: 'online' | 'offline' | 'busy';
  activeSessions: string[];
  totalHandled: number;
  avgRating: number;
}

export interface InterventionRequest {
  id: string;
  sessionId: string;
  requestedAt: string;
  resolvedAt?: string;
  status: 'pending' | 'accepted' | 'resolved' | 'timeout';
  requestedBy: 'user' | 'system' | 'staff';
  reason: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  assignedStaffId?: string;
  notes?: string;
}

const COLLECTIONS = {
  sessions: 'conversations',
  messages: 'messages',
  staff: 'staff',
  interventions: 'interventions',
  analytics: 'analytics',
};

// Create a new conversation session
export const createConversation = async (
  brandId: 'unitec' | 'building',
  language: 'en' | 'es' = 'es',
  source: 'web' | 'website' | 'phone' | 'whatsapp' = 'web',
  metadata?: { userAgent?: string; ipAddress?: string }
): Promise<string> => {
  const sessionId = `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  
  if (getPrivacyMode()) {
    logPrivacy('createConversation');
    return sessionId;
  }
  
  const now = new Date().toISOString();
  
  const session: ConversationSession = {
    id: sessionId,
    status: 'active',
    brandId,
    language,
    createdAt: now,
    lastUpdated: now,
    source,
    topics: [],
    flowStage: 'greeted',
    uiInteractions: 0,
    ...metadata,
    analytics: {
      messageCount: 0,
      userMessageCount: 0,
      avgResponseTime: 0,
      escalationCount: 0,
      productMentions: [],
      staffInteractions: 0,
    },
    messages: []
  };

  // Offline fallback saving
  const local = getLocalSessions();
  local.unshift(session);
  saveLocalSessions(local);

  try {
    await setDoc(doc(db, COLLECTIONS.sessions, sessionId), session);
  } catch (e) {
    console.warn('Failed to write new conversation session to Firestore (key may be suspended):', e);
  }
  
  return sessionId;
};

// Add a message to a conversation
export const addMessage = async (
  sessionId: string,
  message: Omit<ConversationMessage, 'id' | 'timestamp'> & { id?: string; timestamp?: string }
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('addMessage');
    return;
  }
  
  const messageId = message.id || `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const now = new Date().toISOString();
  
  const fullMessage: ConversationMessage = {
    ...message,
    id: messageId,
    timestamp: message.timestamp || now,
  };

  // Update locally
  const local = getLocalSessions();
  const idx = local.findIndex(s => s.id === sessionId);
  if (idx !== -1) {
    if (!local[idx].messages) local[idx].messages = [];
    if (!local[idx].messages?.some(m => m.id === messageId)) {
      local[idx].messages?.push(fullMessage);
    }
    local[idx].lastUpdated = now;
    local[idx].lastMessage = message.text.substring(0, 200);
    if (local[idx].analytics) {
      local[idx].analytics.messageCount = (local[idx].analytics.messageCount || 0) + 1;
    }
    // Track first user message timestamp for funnel time metrics
    if (message.role === 'user') {
      if (!local[idx].analytics) local[idx].analytics = { messageCount: 1, userMessageCount: 1, avgResponseTime: 0, escalationCount: 0, productMentions: [], staffInteractions: 0 };
      local[idx].analytics.userMessageCount = (local[idx].analytics.userMessageCount || 0) + 1;
      if (!local[idx].firstUserMessageAt) {
        local[idx].firstUserMessageAt = now;
        local[idx].flowStage = 'engaging';
      }
    }
    if (!(message as any)?.keepClosed && (local[idx].status === 'completed' || local[idx].status === 'abandoned' || local[idx].status === 'abandoned_at_greeting')) {
      local[idx].status = 'active';
    }
    saveLocalSessions(local);
  }

  // Firestore writes are fire-and-forget — don't block the chat UI
  setDoc(
    doc(db, COLLECTIONS.sessions, sessionId, COLLECTIONS.messages, messageId),
    fullMessage
  ).catch(e => console.warn('Failed to write message to Firestore:', e));

  const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
  getDoc(sessionRef).then(sessionSnap => {
    const updatePayload: any = {
      lastUpdated: now,
      lastMessage: message.text.substring(0, 200),
      'analytics.messageCount': increment(1),
    };

    // First user message: set firstUserMessageAt and flowStage
    if (message.role === 'user') {
      updatePayload['analytics.userMessageCount'] = increment(1);
      if (sessionSnap.exists()) {
        const sessionData = sessionSnap.data() as ConversationSession;
        if (!sessionData.firstUserMessageAt) {
          updatePayload.firstUserMessageAt = now;
          updatePayload.flowStage = 'engaging';
        }
        if (!(message as any)?.keepClosed && (sessionData.status === 'completed' || sessionData.status === 'abandoned' || sessionData.status === 'abandoned_at_greeting')) {
          updatePayload.status = 'active';
        }
      }
    } else {
      if (sessionSnap.exists()) {
        const sessionData = sessionSnap.data() as ConversationSession;
        // `keepClosed`: los mensajes que forman parte del CIERRE (despedida del bot) no reabren
        // la sesión; un mensaje nuevo del cliente (sin la marca) sí la reabre.
        if (!(message as any)?.keepClosed && (sessionData.status === 'completed' || sessionData.status === 'abandoned' || sessionData.status === 'abandoned_at_greeting')) {
          updatePayload.status = 'active';
        }
      }
    }

    updateDoc(sessionRef, updatePayload).catch(e => console.warn('Failed to update session info in Firestore:', e));
  }).catch(e => console.warn('Failed to read session for update:', e));
};

// Update session status
export const updateSessionStatus = async (
  sessionId: string,
  status: ConversationSession['status'],
  assignedTo?: string,
  // Campos extra del cierre (p.ej. closedBy:'bot_polite_exit'). Se escriben en el mismo update
  // para que "quién cerró y por qué" quede guardado junto al estado (política 2026-10-15).
  extra?: Record<string, unknown>
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('updateSessionStatus');
    return;
  }
  
  const now = new Date().toISOString();
  const update: any = {
    status,
    lastUpdated: now,
    ...(extra || {}),
  };
  if (assignedTo) {
    update.assignedTo = assignedTo;
  }

  // Update locally
  const local = getLocalSessions();
  const idx = local.findIndex(s => s.id === sessionId);
  if (idx !== -1) {
    local[idx].status = status;
    local[idx].lastUpdated = now;
    if (assignedTo) {
      local[idx].assignedTo = assignedTo;
    }
    saveLocalSessions(local);
  }

  try {
    if (status === 'completed' || status === 'abandoned') {
      try {
        const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
        const sessionSnap = await getDoc(sessionRef);
        if (sessionSnap.exists()) {
          const sessionData = sessionSnap.data() as ConversationSession;
          if (sessionData.createdAt && !sessionData.duration) {
            const startTime = new Date(sessionData.createdAt).getTime();
            const endTime = Date.now();
            update.duration = Math.floor((endTime - startTime) / 1000);

            // Update locally
            const l2 = getLocalSessions();
            const idx2 = l2.findIndex(s => s.id === sessionId);
            if (idx2 !== -1) {
              l2[idx2].duration = update.duration;
              saveLocalSessions(l2);
            }
          }
          // Smart: if user never sent a message, classify as abandoned_at_greeting
          if (status === 'abandoned') {
            const userMsgCount = sessionData.analytics?.userMessageCount || 0;
            if (userMsgCount === 0) {
              update.status = 'abandoned_at_greeting';
              // Also fix locally
              const l3 = getLocalSessions();
              const idx3 = l3.findIndex(s => s.id === sessionId);
              if (idx3 !== -1) { l3[idx3].status = 'abandoned_at_greeting'; saveLocalSessions(l3); }
            }
          }
        }
      } catch (e) {
        console.error('Error calculating duration:', e);
      }
    }

    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), update);
  } catch (e) {
    console.warn('Failed to update session status in Firestore:', e);
  }
};

// Record a UI interaction (button click, menu selection) for funnel analysis
export const recordUIInteraction = async (sessionId: string): Promise<void> => {
  if (getPrivacyMode()) return;
  const local = getLocalSessions();
  const idx = local.findIndex(s => s.id === sessionId);
  if (idx !== -1) {
    local[idx].uiInteractions = (local[idx].uiInteractions || 0) + 1;
    saveLocalSessions(local);
  }
  try {
    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
      uiInteractions: increment(1),
      lastUpdated: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('Failed to record UI interaction:', e);
  }
};

// Request human intervention
export const requestIntervention = async (
  sessionId: string,
  reason: string,
  priority: 'low' | 'medium' | 'high' | 'urgent' = 'medium'
): Promise<string> => {
  const interventionId = `int_${Date.now()}`;
  
  if (getPrivacyMode()) {
    logPrivacy('requestIntervention');
    return interventionId;
  }
  
  const now = new Date().toISOString();
  
  const intervention: InterventionRequest = {
    id: interventionId,
    sessionId,
    requestedAt: now,
    status: 'pending',
    requestedBy: 'user',
    reason,
    priority,
  };

  // Save locally
  const localInts = getLocalInterventions();
  localInts.unshift(intervention);
  saveLocalInterventions(localInts);

  try {
    await setDoc(doc(db, COLLECTIONS.interventions, interventionId), intervention);
  } catch (e) {
    console.warn('Failed to request intervention in Firestore:', e);
  }
  
  await updateSessionStatus(sessionId, 'human_requested');
  
  return interventionId;
};

// Accept intervention
export const acceptIntervention = async (
  interventionId: string,
  staffId: string
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('acceptIntervention');
    return;
  }
  
  // Update locally
  const localInts = getLocalInterventions();
  const idx = localInts.findIndex(i => i.id === interventionId);
  if (idx !== -1) {
    localInts[idx].status = 'accepted';
    localInts[idx].assignedStaffId = staffId;
    saveLocalInterventions(localInts);
    await updateSessionStatus(localInts[idx].sessionId, 'human_assigned', staffId);
  }

  try {
    await updateDoc(doc(db, COLLECTIONS.interventions, interventionId), {
      status: 'accepted',
      assignedStaffId: staffId,
    });
    
    const intSnap = await getDoc(doc(db, COLLECTIONS.interventions, interventionId));
    if (intSnap.exists()) {
      const data = intSnap.data() as InterventionRequest;
      await updateSessionStatus(data.sessionId, 'human_assigned', staffId);
    }
  } catch (e) {
    console.warn('Failed to accept intervention in Firestore:', e);
  }
};

// Get all conversations with optional filtering
export const getConversations = async (
  filters?: {
    status?: ConversationSession['status'];
    brandId?: 'unitec' | 'building';
    dateFrom?: string;
    dateTo?: string;
    assignedTo?: string;
  }
): Promise<ConversationSession[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getConversations');
    return []; // Return empty array when privacy mode is on
  }
  
  try {
    const q = query(collection(db, COLLECTIONS.sessions), orderBy('lastUpdated', 'desc'));
    const snapshot = await getDocs(q);
    let docs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as ConversationSession));
    if (filters?.status) {
      docs = docs.filter(s => s.status === filters.status);
    }
    if (filters?.brandId) {
      docs = docs.filter(s => s.brandId === filters.brandId);
    }
    return docs;
  } catch (e) {
    console.error('getConversations failed:', e);
    let docs = getLocalSessions();
    if (filters?.status) docs = docs.filter(s => s.status === filters.status);
    if (filters?.brandId) docs = docs.filter(s => s.brandId === filters.brandId);
    return docs;
  }
};

interface ActiveSubscription {
  type: 'conversations' | 'conversation' | 'messages' | 'interventions';
  sessionId?: string;
  callback: Function;
}

const activeSubs: ActiveSubscription[] = [];

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === 'unitec_conversations_fallback') {
      try {
        const local = JSON.parse(event.newValue || '[]');
        activeSubs.forEach(sub => {
          if (sub.type === 'conversations') {
            sub.callback(local);
          } else if (sub.type === 'conversation') {
            sub.callback(local.find((s: any) => s.id === sub.sessionId) || null);
          } else if (sub.type === 'messages') {
            const found = local.find((s: any) => s.id === sub.sessionId);
            sub.callback(found?.messages || []);
          }
        });
      } catch (e) {
        console.error('Failed to parse updated localStorage sessions:', e);
      }
    } else if (event.key === 'unitec_interventions_fallback') {
      try {
        const local = JSON.parse(event.newValue || '[]');
        activeSubs.forEach(sub => {
          if (sub.type === 'interventions') {
            sub.callback(local);
          }
        });
      } catch (e) {
        console.error('Failed to parse updated localStorage interventions:', e);
      }
    }
  });
}

// Sesiones de prueba/sondas del monitor: nunca deben aparecer en el panel ni en sus contadores.
// Debe ser IDÉNTICO a TEST_ID_RE en `api/_analytics-core.js` (panel = informe). Cuando divergieron,
// la misma pantalla mostraba dos totales distintos (4.725 en las tarjetas vs 4.741 en el embudo).
const TEST_SESSION_RE = /^(diag|lat-test|analytics-verify|post-fix|warm-check|secret-verify|verify|test[-_]|review-|plan-|probe[-_]|sweep|abandon-test|staff-test|rules-probe|monitor)/i;
const realOnly = (list: ConversationSession[]) => list.filter((s) => !TEST_SESSION_RE.test(String(s.id || '')));

// Subscribe to real-time conversation updates
export const subscribeToConversations = (
  callback: (sessions: ConversationSession[]) => void
): (() => void) => {
  // Privacy Mode oculta la IDENTIDAD del cliente, no la operación. Antes devolvía una lista vacía,
  // así que con el modo activo el Monitor no mostraba ninguna conversación y parecía roto (y sin
  // conversación seleccionada no se podían poner etiquetas). Ahora se listan enmascaradas.
  const mask = (list: ConversationSession[]): ConversationSession[] => {
    if (!getPrivacyMode()) return list;
    return list.map(s => ({
      ...s,
      customerName: s.customerName ? 'Cliente' : s.customerName,
      customerPhone: s.customerPhone ? '•••••' : s.customerPhone,
      customerEmail: s.customerEmail ? '•••@•••' : s.customerEmail,
    } as ConversationSession));
  };

  // Return local storage fallback immediately
  callback(mask(realOnly(getLocalSessions())));
  
  const subRecord: ActiveSubscription = { type: 'conversations', callback };
  activeSubs.push(subRecord);
  
  const q = query(collection(db, COLLECTIONS.sessions), orderBy('lastUpdated', 'desc'));
  
  let unsubSnapshot = () => {};
  try {
    unsubSnapshot = onSnapshot(q, (snapshot) => {
      const sessions = realOnly(snapshot.docs.map(doc => normalizeSessionFields({ id: doc.id, ...doc.data() }) as ConversationSession));
      const local = getLocalSessions();
      const merged = [...sessions];
      local.forEach(l => {
        if (!merged.some(m => m.id === l.id)) {
          merged.push(l);
        }
      });
      merged.sort((a, b) => new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime());
      saveLocalSessions(merged);
      callback(mask(merged));
    }, (error) => {
      console.warn('Error subscribing to conversations, returning local sessions:', error);
      callback(mask(realOnly(getLocalSessions())));
    });
  } catch (e) {
    console.warn('Failed to setup conversations snapshot subscription:', e);
  }
  
  return () => {
    unsubSnapshot();
    const idx = activeSubs.indexOf(subRecord);
    if (idx !== -1) activeSubs.splice(idx, 1);
  };
};

// Subscribe to a single conversation
export const subscribeToConversation = (
  sessionId: string,
  callback: (session: ConversationSession | null) => void
): (() => void) => {
  // Privacy Mode no debe dejar el panel en blanco: la ficha (estado, etiquetas, notas) es operativa;
  // sólo se enmascara la identidad del cliente. El contenido de los mensajes sí se oculta.
  const maskOne = (x: ConversationSession | null): ConversationSession | null => {
    if (!x || !getPrivacyMode()) return x;
    return {
      ...x,
      customerName: x.customerName ? 'Cliente' : x.customerName,
      customerPhone: x.customerPhone ? '•••••' : x.customerPhone,
      customerEmail: x.customerEmail ? '•••@•••' : x.customerEmail,
    } as ConversationSession;
  };

  // Return local storage immediately
  const local = getLocalSessions();
  callback(maskOne(local.find(s => s.id === sessionId) || null));
  
  const subRecord: ActiveSubscription = { type: 'conversation', sessionId, callback };
  activeSubs.push(subRecord);
  
  let unsubSnapshot = () => {};
  try {
    unsubSnapshot = onSnapshot(
      doc(db, COLLECTIONS.sessions, sessionId),
      (doc) => {
        if (doc.exists()) {
          callback(maskOne(normalizeSessionFields({ id: doc.id, ...doc.data() }) as ConversationSession));
        } else {
          callback(null);
        }
      },
      (error) => {
        console.warn(`Error subscribing to conversation ${sessionId}:`, error);
        callback(maskOne(getLocalSessions().find(s => s.id === sessionId) || null));
      }
    );
  } catch (e) {
    console.warn('Failed to setup single conversation snapshot:', e);
  }
  
  return () => {
    unsubSnapshot();
    const idx = activeSubs.indexOf(subRecord);
    if (idx !== -1) activeSubs.splice(idx, 1);
  };
};

// Get messages for a session
export const getMessages = async (sessionId: string): Promise<ConversationMessage[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getMessages');
    return []; // Return empty when privacy mode is on
  }
  
  const q = query(
    collection(db, COLLECTIONS.sessions, sessionId, COLLECTIONS.messages),
    orderBy('timestamp', 'asc')
  );
  
  const snapshot = await getDocs(q);
  return snapshot.docs.map(doc => doc.data() as ConversationMessage);
};

// Subscribe to messages in real-time
export const subscribeToMessages = (
  sessionId: string,
  callback: (messages: ConversationMessage[]) => void
): (() => void) => {
  if (getPrivacyMode()) {
    logPrivacy('subscribeToMessages');
    callback([]);
    return () => {};
  }
  
  // Return local storage messages immediately
  const localSessions = getLocalSessions();
  const found = localSessions.find(s => s.id === sessionId);
  if (found && found.messages) {
    callback(found.messages);
  }
  
  const subRecord: ActiveSubscription = { type: 'messages', sessionId, callback };
  activeSubs.push(subRecord);
  
  const q = query(
    collection(db, COLLECTIONS.sessions, sessionId, COLLECTIONS.messages),
    orderBy('timestamp', 'asc')
  );
  
  let unsubSnapshot = () => {};
  try {
    unsubSnapshot = onSnapshot(q, (snapshot) => {
      let messages = snapshot.docs.map(doc => normalizeMessage(doc.data(), doc.id) as ConversationMessage);
      const local = getLocalSessions();
      const foundLocal = local.find(s => s.id === sessionId);
      
      // Resiliency for Anonymous sessions: if subcollection is empty but session has inline messages or lastMessage, fallback
      if (messages.length === 0 && foundLocal) {
        if (foundLocal.messages && foundLocal.messages.length > 0) {
          messages = foundLocal.messages;
        } else if (foundLocal.lastMessage) {
          messages = [{
            id: `synthetic_${Date.now()}`,
            role: 'user',
            text: foundLocal.lastMessage,
            timestamp: foundLocal.lastUpdated || new Date().toISOString()
          }];
        }
      }

      const idx = local.findIndex(s => s.id === sessionId);
      if (idx !== -1) {
        local[idx].messages = messages;
        saveLocalSessions(local);
      }
      callback(messages);
    }, (error) => {
      console.warn(`Error subscribing to messages for ${sessionId}:`, error);
      const local = getLocalSessions();
      const f = local.find(s => s.id === sessionId);
      if (f && f.messages) {
        callback(f.messages);
      }
    });
  } catch (e) {
    console.warn('Failed to setup messages snapshot:', e);
  }
  
  return () => {
    unsubSnapshot();
    const idx = activeSubs.indexOf(subRecord);
    if (idx !== -1) activeSubs.splice(idx, 1);
  };
};

// Extract and update customer data from conversation
export const extractCustomerData = async (
  sessionId: string,
  data: ConversationSession['extractedData']
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('extractCustomerData');
    return;
  }
  
  const now = new Date().toISOString();
  // `updateDoc` RECHAZA los valores undefined y el rechazo moría en el catch de abajo: por eso el
  // teléfono que el bot decía "ya registré" nunca llegaba al doc de la sesión. Se limpian primero.
  const safeData: any = data
    ? Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined && v !== null && v !== ''))
    : null;
  const update: any = { lastUpdated: now };
  if (safeData && Object.keys(safeData).length) update.extractedData = safeData;
  if (safeData?.name) update.customerName = safeData.name;
  if (safeData?.email) update.customerEmail = safeData.email;
  if (safeData?.phone) update.customerPhone = safeData.phone;
  // Ciudad capturada en la respuesta de contacto (nombre + WhatsApp + ciudad, una sola vez).
  if (safeData?.city) update.customerCity = safeData.city;

  // Update locally
  const local = getLocalSessions();
  const idx = local.findIndex(s => s.id === sessionId);
  if (idx !== -1) {
    local[idx].extractedData = data;
    local[idx].lastUpdated = now;
    if (data?.name) local[idx].customerName = data.name;
    if (data?.email) local[idx].customerEmail = data.email;
    if (data?.phone) local[idx].customerPhone = data.phone;
    if (data?.city) local[idx].customerCity = data.city;
    saveLocalSessions(local);
  }

  try {
    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), update);
  } catch (e) {
    console.warn('Failed to update customer data in Firestore:', e);
  }
};


// ── Tipificación obligatoria (requisito del cliente) ─────────────────────────────────────────
// Registra el resultado de la atención y cierra la conversación en una sola escritura, más un
// documento de auditoría append-only en conversations/{id}/dispositions. El backend valida lo mismo
// en /api/staff-disposition (ruta del enlace de alerta); aquí se usa desde el panel.
export const saveSessionDisposition = async (
  sessionId: string,
  d: { code: string; label: string; note?: string; followUpAt?: string; byName?: string }
): Promise<void> => {
  const now = new Date().toISOString();
  const disposition = {
    code: d.code,
    label: d.label,
    note: (d.note || '').slice(0, 500),
    followUpAt: d.followUpAt || '',
    by: 'panel',
    byName: d.byName || 'Asesor',
    at: now,
  };
  await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
    disposition,
    dispositionStatus: 'done',
    dispositionRequired: true,
    dispositionCompletedAt: now,
    status: 'completed',
    assignedTo: d.byName || 'Asesor',
    lastUpdated: now,
  });
  // Auditoría: si las reglas no permiten la subcolección, la tipificación ya quedó en la sesión.
  try {
    await addDoc(collection(db, COLLECTIONS.sessions, sessionId, 'dispositions'), disposition);
  } catch (e) {
    console.warn('disposition audit doc skipped:', e);
  }
  const local = getLocalSessions();
  const idx = local.findIndex((x) => x.id === sessionId);
  if (idx !== -1) {
    (local[idx] as any).disposition = disposition;
    (local[idx] as any).dispositionStatus = 'done';
    local[idx].status = 'completed';
    local[idx].lastUpdated = now;
    saveLocalSessions(local);
  }
};

// Marca PERSISTIDA de que el aviso de takeover ya se mostró (para no repetirlo en cada recarga).
export const markStaffNotice = async (sessionId: string): Promise<void> => {
  if (getPrivacyMode()) return;
  try {
    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), { staffNoticeAt: new Date().toISOString() });
  } catch (e) {
    console.warn('Failed to mark staff notice:', e);
  }
};

// Sube un contador ANIDADO de analytics con un path punteado + increment.
// NO usar updateAnalytics para esto: reemplaza el mapa `analytics` completo y borraría los contadores.
export const bumpSessionCounter = async (sessionId: string, field: string, by = 1): Promise<void> => {
  if (getPrivacyMode()) return;
  try {
    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), { [`analytics.${field}`]: increment(by) });
  } catch (e) {
    console.warn('Failed to bump session counter:', e);
  }
};

/**
 * Espera real del cliente hasta la PRIMERA respuesta de un asesor (política 2026-10-15):
 * guarda `firstStaffReplyAt` + `analytics.staffWaitMs` UNA sola vez por sesión. Se llama desde
 * el panel cuando el asesor envía su primer mensaje — así "cuánto esperó el cliente" deja de
 * ser una suposición y aparece en el informe.
 */
export const markFirstStaffReply = async (sessionId: string, waitingSinceIso?: string): Promise<void> => {
  if (getPrivacyMode()) return;
  try {
    const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
    const snap = await getDoc(sessionRef);
    const data: any = snap.exists() ? snap.data() : {};
    if (data.firstStaffReplyAt) return; // ya registrado: no se reescribe
    const since = waitingSinceIso || data.claimedAt || data.lastEscalationAt || data.humanRequestedAt;
    if (!since) return;
    const waitMs = Date.now() - new Date(since).getTime();
    if (!Number.isFinite(waitMs) || waitMs < 0) return;
    await updateDoc(sessionRef, {
      firstStaffReplyAt: new Date().toISOString(),
      'analytics.staffWaitMs': Math.round(waitMs),
    });
  } catch (e) {
    console.warn('markFirstStaffReply failed:', e);
  }
};

// Update conversation analytics
export const updateAnalytics = async (
  sessionId: string,
  analytics: Partial<ConversationSession['analytics']>
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('updateAnalytics');
    return; // Don't save analytics
  }
  
  await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
    analytics: { ...analytics },
  });
};

// Get intervention requests
export const getInterventionRequests = async (
  status?: 'pending' | 'accepted' | 'resolved' | 'timeout'
): Promise<InterventionRequest[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getInterventionRequests');
    return []; // Return empty when privacy mode is on
  }
  
  let q = query(collection(db, COLLECTIONS.interventions), orderBy('requestedAt', 'desc'));
  
  if (status) {
    q = query(q, where('status', '==', status));
  }
  
  const snapshot = await getDocs(q);
  return snapshot.docs.map(doc => doc.data() as InterventionRequest);
};

// Subscribe to intervention requests
export const subscribeToInterventions = (
  callback: (interventions: InterventionRequest[]) => void
): (() => void) => {
  if (getPrivacyMode()) {
    logPrivacy('subscribeToInterventions');
    callback([]);
    return () => {};
  }
  
  // Return local storage immediately
  callback(getLocalInterventions());
  
  const subRecord: ActiveSubscription = { type: 'interventions', callback };
  activeSubs.push(subRecord);
  
  const q = query(collection(db, COLLECTIONS.interventions), orderBy('requestedAt', 'desc'));
  
  let unsubSnapshot = () => {};
  try {
    unsubSnapshot = onSnapshot(q, (snapshot) => {
      const interventions = snapshot.docs.map(doc => doc.data() as InterventionRequest);
      saveLocalInterventions(interventions);
      callback(interventions);
    }, (error) => {
      console.warn('Error subscribing to interventions, using local fallback:', error);
      callback(getLocalInterventions());
    });
  } catch (e) {
    console.warn('Failed to setup interventions snapshot subscription:', e);
  }
  
  return () => {
    unsubSnapshot();
    const idx = activeSubs.indexOf(subRecord);
    if (idx !== -1) activeSubs.splice(idx, 1);
  };
};


// Firestore responde "No document to update" cuando la conversación ya no existe (borrada o
// limpiada). Antes ese texto crudo llegaba a la pantalla del asesor. Aquí se traduce y se descarta
// la copia local para que la sesión fantasma desaparezca de la lista.
const isNotFoundError = (e: any): boolean => {
  const msg = String(e?.message || e?.code || e || '');
  return msg.includes('No document to update') || msg.includes('not-found') || msg.includes('NOT_FOUND');
};

const dropStaleSession = (sessionId: string): void => {
  try {
    const local = getLocalSessions().filter(s => s.id !== sessionId);
    saveLocalSessions(local);
  } catch {}
};

const tagWriteError = (sessionId: string, e: any): Error => {
  if (isNotFoundError(e)) {
    dropStaleSession(sessionId);
    return new Error('Esta conversación ya no existe (fue borrada). Actualiza la lista.');
  }
  return new Error('No se pudo guardar la etiqueta. Reintenta.');
};

// Add a tag to a conversation.
// NOTA: las etiquetas son metadato OPERATIVO (clasificación de la conversación), no contenido del
// chat ni PHI. Antes devolvían sin hacer nada cuando Privacy Mode estaba activo, así que al pulsar
// una etiqueta no pasaba nada: el panel parecía roto. Ahora se guardan siempre.
export const addConversationTag = async (sessionId: string, tag: string): Promise<void> => {
  const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
  try {
    await updateDoc(sessionRef, {
      tags: arrayUnion(tag),
      lastUpdated: new Date().toISOString(),
    });
  } catch (e) {
    throw tagWriteError(sessionId, e);
  }
};

// Quita una etiqueta de la conversación (borrado real, no sólo visual).
export const removeConversationTag = async (sessionId: string, tag: string): Promise<void> => {
  const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
  try {
    await updateDoc(sessionRef, {
      tags: arrayRemove(tag),
      lastUpdated: new Date().toISOString(),
    });
  } catch (e) {
    throw tagWriteError(sessionId, e);
  }
};

// ── Etiquetas POR MENSAJE ────────────────────────────────────────────────────────────────────────
// El asesor marca un mensaje concreto (una queja, una cotización, un dato técnico) y esa marca se
// guarda en el documento del mensaje, no en la conversación.
export const addMessageTag = async (sessionId: string, messageId: string, tag: string): Promise<void> => {
  const ref = doc(db, COLLECTIONS.sessions, sessionId, 'messages', messageId);
  try {
    await updateDoc(ref, { tags: arrayUnion(tag) });
  } catch (e) {
    throw tagWriteError(sessionId, e);
  }
};

export const removeMessageTag = async (sessionId: string, messageId: string, tag: string): Promise<void> => {
  const ref = doc(db, COLLECTIONS.sessions, sessionId, 'messages', messageId);
  try {
    await updateDoc(ref, { tags: arrayRemove(tag) });
  } catch (e) {
    throw tagWriteError(sessionId, e);
  }
};

// Deja la conversación sin ninguna etiqueta.
export const clearConversationTags = async (sessionId: string): Promise<void> => {
  const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
  try {
    await updateDoc(sessionRef, { tags: [], lastUpdated: new Date().toISOString() });
  } catch (e) {
    throw tagWriteError(sessionId, e);
  }
};



// Add a private note to a conversation
export const addConversationNote = async (
  sessionId: string,
  note: { text: string; staffId: string; staffName: string }
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('addConversationNote');
    return; // Don't save notes
  }
  
  const sessionRef = doc(db, COLLECTIONS.sessions, sessionId);
  const session = await getDoc(sessionRef);
  
  if (session.exists()) {
    const data = session.data() as ConversationSession;
    const currentNotes = data.notes || [];
    const newNote = {
      ...note,
      timestamp: new Date().toISOString(),
    };
    await updateDoc(sessionRef, {
      notes: [...currentNotes, newNote],
      lastUpdated: new Date().toISOString(),
    });
  }
};

// Update visitor info for a session
export const updateVisitorInfo = async (
  sessionId: string,
  info: {
    userAgent?: string;
    ipAddress?: string;
    referrer?: string;
    pageUrl?: string;
    location?: string;
    timeOnSite?: number;
    visitCount?: number;
  }
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('updateVisitorInfo');
    return; // Don't save visitor info
  }
  
  await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
    ...info,
    lastUpdated: new Date().toISOString(),
  });
};

// Assign session to staff member
export const assignSession = async (
  sessionId: string,
  staffId: string,
  staffName: string
): Promise<void> => {
  await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
    assignedTo: staffId,
    assignedToName: staffName,
    status: 'human_assigned',
    lastUpdated: new Date().toISOString(),
  });
};

// Bulk update sessions
export const bulkUpdateSessions = async (
  sessionIds: string[],
  update: Partial<ConversationSession>
): Promise<void> => {
  const promises = sessionIds.map(id =>
    updateDoc(doc(db, COLLECTIONS.sessions, id), {
      ...update,
      lastUpdated: new Date().toISOString(),
    })
  );
  await Promise.all(promises);
};

// Get active staff members
export const getActiveStaff = async (): Promise<StaffMember[]> => {
  const q = query(collection(db, COLLECTIONS.staff), where('status', 'in', ['online', 'busy']));
  const snapshot = await getDocs(q);
  return snapshot.docs.map(doc => doc.data() as StaffMember);
};

// Subscribe to staff status changes
export const subscribeToStaff = (
  callback: (staff: StaffMember[]) => void
): (() => void) => {
  const q = query(collection(db, COLLECTIONS.staff), orderBy('status', 'desc'));
  return onSnapshot(q, (snapshot) => {
    const staff = snapshot.docs.map(doc => doc.data() as StaffMember);
    callback(staff);
  }, (error) => {
    console.error('Error subscribing to staff:', error);
  });
};

// Update staff status
export const updateStaffStatus = async (
  staffId: string,
  status: StaffMember['status']
): Promise<void> => {
  await updateDoc(doc(db, COLLECTIONS.staff, staffId), { status });
};

// Get conversation metrics for analytics
export const getInterventions = async (
  status?: InterventionStatus
): Promise<InterventionRequest[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getInterventions');
    return [];
  }
  try {
    const q = query(collection(db, COLLECTIONS.interventions), orderBy('requestedAt', 'desc'));
    const snapshot = await getDocs(q);
    let docs = snapshot.docs.map(doc => doc.data() as InterventionRequest);
    if (status) {
      docs = docs.filter(i => i.status === status);
    }
    return docs;
  } catch (e) {
    console.error('getInterventions failed:', e);
    return [];
  }
};

// Clear an intervention request AND close the session it belongs to.
//
// The second half is the fix for "after the conversation was taken the alert is still there": the old
// version flipped only the intervention doc and left the SESSION in `human_assigned` forever, so it
// never left the alert queue. `resolvedAt`/`resolvedBy`/`resolution` are stamped on both so the
// history tab and the session agree on who closed it and when.
export const clearIntervention = async (
  interventionId: string,
  resolution: string = 'Resolved by staff',
  staffName: string = 'Asesor'
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('clearIntervention');
    return;
  }
  const stamp = new Date().toISOString();
  await updateDoc(doc(db, COLLECTIONS.interventions, interventionId), {
    status: 'resolved',
    resolution,
    resolvedAt: stamp,
    resolvedBy: staffName,
  });
  try {
    const snap = await getDoc(doc(db, COLLECTIONS.interventions, interventionId));
    const sessionId = snap.exists() ? String((snap.data() as InterventionRequest).sessionId || '') : '';
    if (sessionId) await resolveConversation(sessionId, staffName, resolution);
  } catch (e) {
    console.warn('clearIntervention could not close the session:', e);
  }
};

// Resolve a conversation: terminal status + stamp, and every still-open intervention for it closed too.
// This is what actually clears the alert and the "Needs Human" badge, because the panel queue is driven
// by the SESSION status. Terminal is safe: a new customer message reactivates the session to 'active',
// exactly as it already does for 'completed' and 'abandoned'.
export const resolveConversation = async (
  sessionId: string,
  staffName: string = 'Asesor',
  resolution: string = 'Resuelta por el asesor'
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('resolveConversation');
    return;
  }
  const stamp = new Date().toISOString();

  // 1. close every intervention still open for this session
  try {
    const snap = await getDocs(query(collection(db, COLLECTIONS.interventions), where('sessionId', '==', sessionId)));
    await Promise.all(
      snap.docs
        .filter((d) => {
          const s = d.data().status;
          return s === 'pending' || s === 'accepted';
        })
        .map((d) => updateDoc(d.ref, { status: 'resolved', resolution, resolvedAt: stamp, resolvedBy: staffName }))
    );
  } catch (e) {
    console.warn('resolveConversation: interventions not closed:', e);
  }

  // 2. the session itself
  await updateSessionStatus(sessionId, 'resolved', staffName);
  try {
    await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
      resolvedAt: stamp,
      resolvedBy: staffName,
      resolution,
      resolvedFrom: 'staff_view',
    });
  } catch (e) {
    console.warn('resolveConversation: session stamp failed:', e);
  }
};

// Analytics summary data
export const getAnalyticsSummary = async (
  dateFrom?: string,
  dateTo?: string
): Promise<{
  total: number;
  active: number;
  completed: number;
  humanRequested: number;
  avgDuration: number;
  avgResponseTime: number;
  satisfactionRate: number;
}> => {
  try {
    const q = query(collection(db, COLLECTIONS.sessions), orderBy('lastUpdated', 'desc'));
    const snapshot = await getDocs(q);
    let sessions = snapshot.docs.map(doc => doc.data() as ConversationSession);

    if (dateFrom) {
      const fromTime = new Date(dateFrom).getTime();
      sessions = sessions.filter(s => new Date(s.createdAt).getTime() >= fromTime);
    }
    if (dateTo) {
      const toTime = new Date(dateTo).getTime();
      sessions = sessions.filter(s => new Date(s.createdAt).getTime() <= toTime);
    }

    const total = sessions.length;
    const active = sessions.filter(s => s.status === 'active').length;
    const completed = sessions.filter(s => s.status === 'completed').length;
    const humanRequested = sessions.filter(s => s.status === 'human_requested').length;

    const avgDuration = total > 0
      ? sessions.reduce((acc, s) => acc + (s.duration || 0), 0) / total
      : 0;

    const avgResponseTime = total > 0
      ? sessions.reduce((acc, s) => acc + (s.analytics?.avgResponseTime || 0), 0) / total
      : 0;

    const positiveSessions = sessions.filter(s => (s.sentimentScore || 0) > 0.3).length;
    const satisfactionRate = total > 0 ? (positiveSessions / total) * 100 : 0;

    return {
      total,
      active,
      completed,
      humanRequested,
      avgDuration,
      avgResponseTime,
      satisfactionRate,
    };
  } catch (e) {
    console.error('getAnalyticsSummary failed:', e);
    return {
      total: 0, active: 0, completed: 0, humanRequested: 0,
      avgDuration: 0, avgResponseTime: 0, satisfactionRate: 0
    };
  }
};

// Export collections for direct access
export { COLLECTIONS };

// Save AI-generated summary and Q&A pairs to a conversation
export const saveConversationSummary = async (
  sessionId: string,
  summary: string,
  qaPairs: Array<{ question: string; answer: string; category?: string }>
): Promise<void> => {
  if (getPrivacyMode()) {
    logPrivacy('saveConversationSummary');
    return;
  }
  await updateDoc(doc(db, COLLECTIONS.sessions, sessionId), {
    summary,
    qaPairs,
    summaryGeneratedAt: new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
  });
};

// Get all completed sessions with summaries (for retraining analytics)
export const getSessionsWithSummaries = async (
  dateFrom?: string
): Promise<ConversationSession[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getSessionsWithSummaries');
    return [];
  }
  try {
    const q = query(
      collection(db, COLLECTIONS.sessions),
      orderBy('lastUpdated', 'desc')
    );
    const snapshot = await getDocs(q);
    let docs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as ConversationSession));
    docs = docs.filter(s => s.status === 'completed');
    if (dateFrom) {
      const fromTime = new Date(dateFrom).getTime();
      docs = docs.filter(s => new Date(s.createdAt).getTime() >= fromTime);
    }
    return docs;
  } catch (e) {
    console.error('getSessionsWithSummaries failed:', e);
    const local = getLocalSessions().filter(s => s.status === 'completed');
    return local;
  }
};

// Fetch ALL sessions (any status) for backfill — no date filter, large limit
export const getAllSessionsForBackfill = async (): Promise<ConversationSession[]> => {
  if (getPrivacyMode()) {
    logPrivacy('getAllSessionsForBackfill');
    return [];
  }
  try {
    const q = query(
      collection(db, COLLECTIONS.sessions),
      orderBy('lastUpdated', 'desc')
    );
    const snapshot = await getDocs(q);
    return snapshot.docs.map(d => d.data() as ConversationSession);
  } catch (e) {
    console.error('getAllSessionsForBackfill failed:', e);
    return getLocalSessions();
  }
};




