// @ts-nocheck
import { summarizeSessionNow } from '../services/retentionService';

import React, { useState, useRef, useEffect } from 'react';
import { db } from '../firebase';
import { doc, getDoc } from 'firebase/firestore';
import { Message, QuickAction, Language } from '../types';
import { saveChatSession } from '../services/firestoreService';
import { sendMessageToGemini, setCurrentChatSessionId, setVoiceTakeover } from '../services/geminiService';
import { createConversation, addMessage, requestIntervention, extractCustomerData, updateSessionStatus, subscribeToConversation, subscribeToMessages, markStaffNotice, bumpSessionCounter } from '../services/conversationService';
import { notifyStaffIntervention, triggerEscalation } from '../services/notificationService';
import { Send, User, Box, DollarSign, Hammer, BookOpen, CheckCircle2, Truck, FileText, RefreshCcw, Percent, Headphones, CreditCard, Lock, MessageSquare, MapPin } from 'lucide-react';
import { GenerateContentResponse } from '@google/genai';
import { UI_TRANSLATIONS } from '../constants';
import Markdown from 'react-markdown';
import { motion } from 'motion/react';

/**
 * Registra un turno del onboarding en el servidor (SIN coste de IA).
 * Antes los pasos nombre/teléfono/perfil se respondían solo en el navegador: se
 * hacía `return` antes de tocar el servidor, así que esos mensajes no quedaban
 * registrados en ninguna parte y el panel los contaba como "sin interacción".
 */
const recordOnboardingTurn = async (
  sessionId: string | null,
  userText: string,
  replyText: string,
  stage: 'name' | 'phone' | 'profession' | 'menu',
  brand: string = 'unitec',
): Promise<void> => {
  if (!sessionId || !userText) return;
  try {
    await fetch('/api/record-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, userText, replyText, brand, stage }),
    });
  } catch (e) {
    console.warn('recordOnboardingTurn failed', e);
  }
};

// El primer mensaje del visitante suele ser su PREGUNTA, no su nombre. Novedades Chatbot 8:
// solo se saluda por su nombre si lo escribió EXPLÍCITAMENTE ("me llamo X", "mi nombre es X",
// "soy X"). Un nombre "a secas" NO se acepta: aceptarlo produjo "¡Un gusto conocerte, Piso deck!"
// y dejó sin responder la pregunta del cliente.
const NAME_PATTERN = /(?:me\s+llamo|mi\s+nombre\s+es|soy)\s+([a-záéíóúñ]{2,30})/i;
// "soy distribuidor", "soy cliente final"… no son nombres
const NOT_A_NAME = /^(distribuidor|distribuidora|mayorista|cliente|final|arquitecto|arquitecta|constructor|constructora|dise[nñ]ador|dise[nñ]adora|contratista|ingeniero|ingeniera|maestro|de|del|la|el|un|una|interesado|interesada|proveedor)$/i;
const INTENT_RE = /(precio|cotiz|valor|cu[aá]nto|stock|disponib|env[ií]o|despach|instala|m[aá]rmol|pvc|wpc|spc|d[oó]nde|ubicad|producto|cat[aá]logo|comprar|pedido|mayorista|descuento|ficha|asesor|necesito|quiero|quisiera|informaci[oó]n|piso|deck|panel|pared|fachada|cubierta|teja|l[aá]mina|cielo|cornisa|list[oó]n|muroflex|uniflex|arqunitec|arqnitec|acolchad|ac[uú]stic|foam|board|policarbonato|jard[ií]n|led|z[oó]calo|omega|vigueta|[aá]ngulo|caballete|perfil|tornillo|clip|esquinero|cinta|adhesivo|pegat|transformador|control|referencia|metros?|m2|m²|medidas?|área|area|obra|remodela)/i;
const GREETING_RE = /^(hola+|buenas|buenos d[ií]as|buenas tardes|buenas noches|hi|hello|hey|qu[eé] tal)[\s!.,]*$/i;
const looksLikeIntent = (t: string): boolean => {
  const s = String(t || '').trim();
  if (!s) return false;
  if (INTENT_RE.test(s)) return true;
  return s.split(/\s+/).length > 2 && !GREETING_RE.test(s);
};
// Devuelve el nombre SOLO si viene de una frase explícita ("me llamo Ana") y no es un
// producto, una profesión ni una necesidad.
// Ciudad capturable de forma segura: lista cerrada (sin regex abierto sobre texto libre).
// Solo se persiste cuando la IA pidió el contacto (ver sendMessageInner/pendingPhoneRequest).
const KNOWN_CITIES: Record<string, string> = {
  bogotá: 'Bogotá', bogota: 'Bogotá',
  medellín: 'Medellín', medellin: 'Medellín',
  cali: 'Cali', barranquilla: 'Barranquilla', cartagena: 'Cartagena',
  cúcuta: 'Cúcuta', cucuta: 'Cúcuta', bucaramanga: 'Bucaramanga',
  pereira: 'Pereira', manizales: 'Manizales', ibagué: 'Ibagué', ibague: 'Ibagué',
  villavicencio: 'Villavicencio', pasto: 'Pasto', montería: 'Montería', monteria: 'Montería',
  neiva: 'Neiva', 'santa marta': 'Santa Marta', valledupar: 'Valledupar', armenia: 'Armenia',
  sincelejo: 'Sincelejo', popayán: 'Popayán', popayan: 'Popayán', tunja: 'Tunja',
  riohacha: 'Riohacha', florencia: 'Florencia', yopal: 'Yopal', miami: 'Miami',
  orlando: 'Orlando', 'nueva york': 'Nueva York', guadalajara: 'Guadalajara',
};
const extractCity = (t: string): string | null => {
  const low = String(t || '').toLowerCase();
  for (const key of Object.keys(KNOWN_CITIES)) {
    if (low.includes(key)) return KNOWN_CITIES[key];
  }
  return null;
};

const explicitName = (t: string): string => {
  const s = String(t || '').trim();
  const m = s.match(NAME_PATTERN);
  if (!m) return '';
  const candidate = m[1].trim();
  if (NOT_A_NAME.test(candidate) || INTENT_RE.test(candidate)) return '';
  // "soy X" con una consulta larga detrás no es un saludo por nombre
  if (!/me\s+llamo|mi\s+nombre\s+es/i.test(s) && looksLikeIntent(s) && s.split(/\s+/).length > 3) return '';
  return candidate;

// Horas de silencio Bogotá: 21:00-07:00. No se dispara recordatorio ni oferta de llamada en este tramo.
const isQuietHoursBogota = (): boolean => {
  const h = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/Bogota' }).format(new Date()));
  return h >= 21 || h < 7;
};
};

// ── Despedida educada (2026-10-15, decisión del owner) ──────────────────────────
// Espejo CLIENTE de api/turn-text.js detectClosing() — mantener los dos en sync.
// El cliente que dice que no quiere nada más recibe una despedida cálida con el sitio web
// en vez de un "¿algo más?" eterno. Guardas para que NUNCA dispare en una consulta real.
const CLOSING_PHRASES = ['no gracias', 'nada mas', 'nada más', 'eso es todo', 'es todo',
  'ya esta', 'ya está', 'listo gracias', 'ok gracias', 'muchas gracias', 'solo eso',
  'por ahora nada', 'así está bien', 'asi esta bien', 'bye', 'chao', 'chau', 'adios', 'adiós',
  'hasta luego', 'nos vemos'];
const QUERY_HINT_RE = /(\?|¿|precio|valor|cu[aá]nto|costo|medida|color|referencia|\bref\b|d[oó]nde|donde|ubicaci[oó]n|cotiza|cat[aá]logo|ficha|stock|disponib|env[ií]o|despacho|pago|instala|comercial|residencial|mayorista)/i;
const detectClosing = (t: string): { isClosing: boolean; phrase: string } => {
  const raw = String(t || '').trim();
  const text = raw.toLowerCase();
  if (!text || raw.length > 90) return { isClosing: false, phrase: '' };
  if (QUERY_HINT_RE.test(text)) return { isClosing: false, phrase: '' };
  const phrase = CLOSING_PHRASES.find((p) => text.includes(p)) || '';
  return { isClosing: Boolean(phrase), phrase };
};
const COMPANY_WEBSITE = 'https://www.unitecusadesign.com/';
const COMPANY_WA = 'https://wa.me/573142332147';

interface ChatTabProps {
  quickActions: QuickAction[];
  initialMessage?: string;
  emergencyMode?: boolean;
  language: Language;
  customGreeting?: string;
  bgImage?: string;
  brandId?: 'unitec' | 'building';
}

const ChatTab: React.FC<ChatTabProps> = ({ quickActions, initialMessage, emergencyMode, language, customGreeting, bgImage, brandId }) => {
  const t = UI_TRANSLATIONS[language];
  // Per-brand contacts: the error fallback used to hand a Miami customer UNITEC's Colombian
  // WhatsApp number, which is exactly the leak the brand split is meant to prevent.
  const companyWa = brandId === 'building' ? 'https://wa.me/17869685783' : COMPANY_WA;
  const companySite = brandId === 'building' ? 'https://www.building-innovation.us/' : COMPANY_WEBSITE;
  // Nombre del bot configurable (Ajustes/entrenamiento → config/main.botName).
  // Per brand: config/main.botNameBuilding overrides the shared botName for Building Innovation,
  // so the Miami widget never greets as "IAgo UNITEC".
  const [botName, setBotName] = useState<string>(brandId === 'building' ? 'IAgo' : 'Decky');
  useEffect(() => {
    let alive = true;
    fetch(`/api/chat-config?brand=${brandId || 'unitec'}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive && d?.botName) setBotName(String(d.botName)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [brandId]);
  
  const [onboardingStage, setOnboardingStage] = useState<'name' | 'phone' | 'profession' | 'ready'>(() => {
    if (typeof window !== 'undefined') {
      try {
        const historyKey = `unitec_chat_history_${brandId || 'unitec'}`;
        const saved = localStorage.getItem(historyKey);
        if (saved && JSON.parse(saved).length > 1) {
          return 'ready';
        }
      } catch (e) {}
    }
    return 'name';
  });

  const [messages, setMessages] = useState<Message[]>(() => {
    if (typeof window !== 'undefined') {
      try {
        const historyKey = `unitec_chat_history_${brandId || 'unitec'}`;
        const saved = localStorage.getItem(historyKey);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (parsed && parsed.length > 0) {
            return parsed.map((m: any) => ({ ...m, ...(m?.id === 'welcome' ? { skipFirestore: true } : {}), timestamp: new Date(m.timestamp) }));
          }
        }
      } catch (e) {
        console.error("Failed to load chat history from localStorage", e);
      }
    }
    
    const brandName = brandId === 'unitec' ? 'Unitec USA Design' : 'Building Innovation';
    // Nombre y redacción tomados de la configuración (config/main.botName). Antes estaba fijo en el
    // código como "Decky", por eso el cambio pedido en el campo de entrenamiento no se veía.
    const welcomeText = language === 'en'
      ? `Hello, 👋 Welcome to ${brandName}, your partner in constructive solutions and alternatives.\n\nMy name is ${botName}👷 and I'll help you find, among more than 500 products, what your project needs.\nSo I can help you right away: what product are you looking for, or what do you need a quote for?`
      : `Hola, 👋 Bienvenido a ${brandName}, tu aliado en soluciones y alternativas constructivas.\n\nMi nombre es ${botName}👷 y te voy a ayudar a encontrar, entre más de 500 productos, lo que tu proyecto necesita.\nPara ayudarte de una vez, cuéntame: ¿qué producto buscas o qué necesitas cotizar?`;

    return [
      {
        id: 'welcome',
        role: 'model',
        text: welcomeText,
        timestamp: new Date(),
        skipFirestore: true // UI greeting only — never written to the session transcript
      }
    ];
  });

  // Save messages to localStorage for refresh resiliency (debounced to avoid excessive writes)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const timer = setTimeout(() => {
      try {
        const historyKey = `unitec_chat_history_${brandId || 'unitec'}`;
        localStorage.setItem(historyKey, JSON.stringify(messages));
      } catch (e) {
        console.error("Failed to save chat history to localStorage", e);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [messages, brandId]);
  const [inputText, setInputText] = useState('');

  const [showPaymentSimulation, setShowPaymentSimulation] = useState(false);
  const [paymentAmount, setPaymentAmount] = useState<number>(0);
  const [paymentName, setPaymentName] = useState('');
  const [paymentEmail, setPaymentEmail] = useState('no-email@unitec.com');
  const [isPaying, setIsPaying] = useState(false);
  const [paymentSuccess, setPaymentSuccess] = useState(false);

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  
  const [sessionStatus, setSessionStatus] = useState<'active' | 'human_requested' | 'human_assigned' | 'completed' | 'abandoned'>('active');
  const [showBookingConfirmation, setShowBookingConfirmation] = useState(false);
  const [confirmedDate, setConfirmedDate] = useState<string | null>(null);
  
  const [showEmailConfirmation, setShowEmailConfirmation] = useState(false);
  const [emailSentTo, setEmailSentTo] = useState<string | null>(null);
  const [extractedPii, setExtractedPii] = useState<{name?: string, phone?: string, email?: string, profession?: string} | null>(null);
  const [intentCategory, setIntentCategory] = useState<string | null>(null);
  
  // ===== NEW: Conversation Tracking =====
  const [conversationId, setConversationId] = useState<string | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  const [showInterventionRequest, setShowInterventionRequest] = useState(false);
  const [interventionReason, setInterventionReason] = useState('');
  const [isRequestingIntervention, setIsRequestingIntervention] = useState(false);


  // Session is maintained continuously across mounts unless explicitly resolved by admin

  useEffect(() => {
    const handleHashChange = () => {
      const hash = window.location.hash;
      if (hash.startsWith('#payment-simulation')) {
        const params = new URLSearchParams(hash.substring(hash.indexOf('?')));
        setPaymentAmount(parseFloat(params.get('amount') || '0'));
        setPaymentName(decodeURIComponent(params.get('name') || ''));
        setPaymentEmail(decodeURIComponent(params.get('email') || 'no-email@unitec.com'));
        setShowPaymentSimulation(true);
        // Clear hash
        window.history.replaceState(null, '', ' ');
      }
    };
    handleHashChange();
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const hasProcessedInitial = useRef(false);

  // ===== 100% ACCOUNTABILITY: Initialize & Sync Conversation Session for EVERY Visitor =====
  useEffect(() => {
    const initConversation = async () => {
      try {
        const storageKey = `unitec_chat_conversation_id_${brandId || 'unitec'}`;
        const timestampKey = `unitec_chat_session_time_${brandId || 'unitec'}`;
        
        let existingId = typeof window !== 'undefined' ? localStorage.getItem(storageKey) : null;
        let lastSessionTime = typeof window !== 'undefined' ? localStorage.getItem(timestampKey) : null;
        const now = Date.now();

        // Create a new session if:
        // 1. No existing session ID in localStorage
        // 2. Previous session is older than 12 hours (new visit/day)
        const isExpired = !!lastSessionTime && (now - parseInt(lastSessionTime, 10) > 12 * 60 * 60 * 1000);

        if (!existingId || isExpired) {
          if (typeof window !== 'undefined' && isExpired) {
            localStorage.removeItem(storageKey);
            localStorage.removeItem(timestampKey);
          }
          // First real message creates the session. Page loads must not.
          return;
        }
        // else: KEEP the existing session — do NOT create a duplicate.
        // (Old behavior created a new empty session on every reload, which
        // inflated totals with zero-message ghost sessions.)

        // Expose the session id to the chat proxy so /api/chat records every
        // real turn server-side (analytics ground truth, works on all origins).
        setCurrentChatSessionId(existingId);
        conversationIdRef.current = existingId;
        setConversationId(existingId);
      } catch (e) {
        console.warn('Failed to initialize conversation session:', e);
      }
    };
    initConversation();
  }, [brandId, language]);

  // ===== FULL MEMORY: Save ALL messages to Firestore, never skip any =====
  // Track which message IDs have already been successfully saved to avoid duplicates
  const savedMessageIds = useRef<Set<string>>(new Set());

  // Contacto a demanda: el teléfono se pide UNA sola vez y solo cuando el visitante
  // pide una cotización (antes se pedían nombre + teléfono + perfil antes de dejarlo
  // escribir, y la mayoría se iba sin preguntar nada).
  const pendingPhoneRequest = useRef(false);
  // ¿La IA acababa de pedir el contacto (WhatsApp/nombre/ciudad)? Solo entonces la próxima
  // respuesta del cliente se interpreta como esa captura. Sin esta guarda, un mensaje
  // cualquiera se "masticaba" como respuesta a una pregunta de teléfono que nadie hizo.
  const phoneAskedByBotRef = useRef(false);
  const phoneAlreadyAsked = useRef(false);
  const sendingRef = useRef(false); // sync re-entrancy guard (isLoading state lags one render)

  // La voz respeta el takeover igual que el texto (mismo estado que dispara el aviso visible).
  useEffect(() => {
    setVoiceTakeover(
      sessionStatus === 'human_assigned'
        ? (language === 'en'
          ? 'An advisor is already handling this conversation - I am listening but I will not answer over them. Your message was recorded.'
          : 'Un asesor del equipo ya esta atendiendo esta conversacion: escucho, pero no respondo por el. Tu mensaje quedo registrado.')
        : ''
    );
  }, [sessionStatus, language]);

  useEffect(() => {
    if (!conversationId || messages.length === 0) return;
    // During streaming, the model message is incomplete  wait until done
    if (isLoading) return;

    // Save every message that hasn't been saved yet
    messages.forEach((msg) => {
      if (savedMessageIds.current.has(msg.id)) return; // Already saved
      if (!msg.text || msg.text.trim() === '') return;   // Skip empty
      if (msg.skipFirestore) return; // /api/chat already records this turn

      savedMessageIds.current.add(msg.id);
      addMessage(conversationId, {
        id: msg.id,
        role: msg.role as 'user' | 'model',
        text: msg.text,
        timestamp: msg.timestamp instanceof Date ? msg.timestamp.toISOString() : new Date(msg.timestamp).toISOString(),
        // La marca del cierre se PROPAGA al doc: si se pierde, el guardado reabre la sesión que
        // acabamos de cerrar (verificado en vivo con la despedida del bot).
        ...((msg as any).keepClosed ? { keepClosed: true } : {}),
      } as any).catch((e: any) => {
        // Remove from set so it retries next render
        savedMessageIds.current.delete(msg.id);
        console.warn('Failed to save message to Firestore, will retry:', e);
      });
    });
  }, [messages, conversationId, isLoading]);
  // ===== Handle Session Status & Staff Intervention Messages =====
  useEffect(() => {
    if (!conversationId) return;
    
    const unsubStatus = subscribeToConversation(conversationId, (session) => {
      if (session && session.status) {
        setSessionStatus(session.status);
      }
      // Bandera PERSISTIDA del aviso de takeover: sobrevive recargas (no se repite cada vez que entra).
      if (session && (session as any).staffNoticeAt) {
        staffNoticeAtRef.current = (session as any).staffNoticeAt;
      }
    });

    const unsubMessages = subscribeToMessages(conversationId, (remoteMessages) => {
      if (!remoteMessages || remoteMessages.length === 0) return;
      
      const staffMsgs = remoteMessages.filter((m: any) => m.role === "staff" || m.isStaff);
      if (staffMsgs.length > 0) {
        setMessages(prev => {
          const existingIds = new Set(prev.map(m => m.id));
          const newMsgs = staffMsgs
            .filter((m: any) => !existingIds.has(m.id))
            .map((m: any) => ({
              id: m.id || Date.now().toString(),
              role: "model" as const,
              // Sin el prefijo "[Staff]": el cliente leía "[Staff] Perfecto señora Maria…" y sonaba a
              // máquina. La etiqueta del asesor solo se muestra en el panel, nunca al cliente.
              text: String(m.text || ''),
              timestamp: new Date(m.timestamp),
              // ONE WRITER PER TURN. Este mensaje YA está en Firestore (el panel lo escribió con
              // role:'staff'); sin este flag el efecto de guardado de abajo lo re-escribía con
              // role:'model' y el prefijo dentro del texto — corrompiendo el doc del asesor.
              skipFirestore: true,
            }));
          
          if (newMsgs.length > 0) {
            lastStaffMsgAtRef.current = Date.now();
            return [...prev, ...newMsgs].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
          }
          return prev;
        });
      }
    });

    return () => {
      unsubStatus();
      unsubMessages();
    };
  }, [conversationId]);
// Sync to Firebase (Handled by addMessage above)

  // Update welcome message when language or brandId changes, but only if it's the only message
  useEffect(() => {
    if (messages.length === 1 && messages[0].id === 'welcome') {
        const brandName = brandId === 'unitec' ? 'Unitec USA Design' : 'Building Innovation';
        // Mismo saludo data-driven (config/main.botName) que el saludo inicial: este bloque
        // reescribía el mensaje de bienvenida con el texto fijo y volvía a poner "Decky".
        const welcomeText = language === 'en'
          ? `Hello, 👋 Welcome to ${brandName}, your partner in constructive solutions and alternatives.\n\nMy name is ${botName}👷 and I'll help you find, among more than 500 products, what your project needs.\nSo I can help you right away: what product are you looking for, or what do you need a quote for?`
          : `Hola, 👋 Bienvenido a ${brandName}, tu aliado en soluciones y alternativas constructivas.\n\nMi nombre es ${botName}👷 y te voy a ayudar a encontrar, entre más de 500 productos, lo que tu proyecto necesita.\nPara ayudarte de una vez, cuéntame: ¿qué producto buscas o qué necesitas cotizar?`;
        
        setMessages([{
            id: 'welcome',
            role: 'model',
            text: welcomeText,
            timestamp: new Date(),
            skipFirestore: true // UI greeting only — never written to the session transcript
        }]);
    }
  }, [language, brandId, botName]);


  useEffect(() => {
    if (initialMessage && !hasProcessedInitial.current && !isLoading && !error) {
      hasProcessedInitial.current = true;
      handleSendMessage(initialMessage);
    }
  }, [initialMessage]);

  useEffect(() => {
    if (showBookingConfirmation) {
        const timer = setTimeout(() => setShowBookingConfirmation(false), 8000);
        return () => clearTimeout(timer);
    }
  }, [showBookingConfirmation]);

  useEffect(() => {
    if (showEmailConfirmation) {
        const timer = setTimeout(() => setShowEmailConfirmation(false), 8000);
        return () => clearTimeout(timer);
    }
  }, [showEmailConfirmation]);

   // ===== Idle timer: reminder at 3 min + call offer at 8 min =====
  // Two stages, both keyed to the LAST USER message. Bot messages don't reset.
  // Stage A (3 min): friendly reminder. Stage B (8 min): offer a commercial call.
  // Cancelled immediately when the user writes again; one reminder and one offer per session.
  // Quiet hours 21:00-07:00 Bogotá: no reminder, no offer.
  useEffect(() => {
    if (sessionStatus !== 'active' || !conversationId || messages.length <= 1) return;

    const lastUserMessage = [...messages].reverse().find(m => m.role === 'user');
    const lastUserMsgTime = lastUserMessage?.timestamp ? new Date(lastUserMessage.timestamp).getTime() : Date.now();
    idleLastUserAtRef.current = lastUserMsgTime;

    const clearIdleTimers = () => {
      if (idleReminderRef.current) { clearTimeout(idleReminderRef.current); idleReminderRef.current = null; }
      if (idleOfferRef.current) { clearTimeout(idleOfferRef.current); idleOfferRef.current = null; }
    };

    const scheduleIdleTimers = () => {
      if (sessionStatus !== 'active' || !conversationId) return;
      if (isQuietHoursBogota()) return;

      const now = Date.now();
      const sinceUser = now - idleLastUserAtRef.current;

      // Stage A: reminder at 3 minutes of silence (once per session)
      if (!idleReminderSentRef.current) {
        const reminderDelay = Math.max(0, 3 * 60 * 1000 - sinceUser);
        idleReminderRef.current = setTimeout(() => {
          if (idleReminderSentRef.current || isQuietHoursBogota()) return;
          if (Date.now() - idleLastUserAtRef.current < 3 * 60 * 1000) return; // user replied in the meantime
          const alreadyReminded = messages.some(m => String(m.id).startsWith('idle_reminder_'));
          if (!alreadyReminded) {
            const reminderText = language === 'en'
              ? 'Are you still there? I can keep helping with your project or prepare a quote whenever you are ready.'
              : '¿Sigues ahí? Puedo seguir ayudándote con tu proyecto o prepararte una cotización cuando quieras.';
            setMessages(prev => [...prev, {
              id: `idle_reminder_${Date.now()}`,
              role: 'model',
              text: reminderText,
              timestamp: new Date(),
              skipFirestore: true
            }]);
            recordOnboardingTurn(conversationId, '', reminderText, 'menu', brandId).catch(() => {});
          }
          idleReminderSentRef.current = true;
        }, reminderDelay);
      }

      // Stage B: call offer at 8 minutes of silence (once per session)
      if (!idleOfferMadeRef.current) {
        const offerDelay = Math.max(0, 8 * 60 * 1000 - sinceUser);
        idleOfferRef.current = setTimeout(() => {
          if (idleOfferMadeRef.current || isQuietHoursBogota()) return;
          if (Date.now() - idleLastUserAtRef.current < 8 * 60 * 1000) return; // user replied in the meantime
          const alreadyOffered = messages.some(m => String(m.id).startsWith('idle_call_offer_'));
          if (!alreadyOffered) {
            const waLink = 'https://wa.me/573142332147';
            const offerText = language === 'en'
              ? `Would you like a sales advisor to call you? Just say "sí" and I will ask for your name, phone number and city so they can contact you. Or write to us directly on WhatsApp: ${waLink}`
              : `¿Te gustaría que un asesor comercial te llame? Solo responde "sí" y te pido tu nombre, número de teléfono y ciudad para que te contacten. O escríbenos directamente por WhatsApp: ${waLink}`;
            setMessages(prev => [...prev, {
              id: `idle_call_offer_${Date.now()}`,
              role: 'model',
              text: offerText,
              timestamp: new Date(),
              skipFirestore: true
            }]);
            idleOfferMadeRef.current = true;
            pendingCallRequest.current = true;
            phoneAskedByBotRef.current = true; // next user message is treated as the call acceptance
          }
        }, offerDelay);
      }
    };

    clearIdleTimers();
    scheduleIdleTimers();

    return () => {
      clearIdleTimers();
    };
  }, [messages[messages.length - 1]?.id, messages.filter(m => m.role === 'user').length, sessionStatus, conversationId, language]);

  // ===== Cierre real: pestaña / computador / teléfono =====
  // Antes el único rastro de abandono era el idle de 15 min del barrido: cerrar la pestaña no dejaba
  // ninguna señal. Un beacon al cerrar marca la salida en segundos y dispara el aviso al equipo.
  const stageRef = useRef(onboardingStage);
  useEffect(() => { stageRef.current = onboardingStage; }, [onboardingStage]);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.sendBeacon) return;
    const send = (reason: string) => {
      const sid = conversationIdRef.current;
      if (!sid) return;
      try {
        const payload = JSON.stringify({
          sessionId: sid,
          brand: brandId || 'unitec',
          reason,
          stage: stageRef.current,
        });
        // text/plain => petición simple, sin preflight (sendBeacon no admite cabeceras propias).
        navigator.sendBeacon('/api/session-exit', new Blob([payload], { type: 'text/plain;charset=UTF-8' }));
      } catch { /* nunca romper la salida de la página */ }
    };
    const onPageHide = () => send('pagehide');
    const onVisibility = () => send(document.visibilityState === 'hidden' ? 'hidden' : 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [brandId]);

  // Robust Auto-Scroll Implementation
  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    if (messagesEndRef.current) {
        messagesEndRef.current.scrollIntoView({ behavior, block: 'end' });
    }
  };

  // Scroll on message updates or loading state changes
  useEffect(() => {
    // For streaming updates, 'auto' is usually better than 'smooth' to prevent jitter
    const behavior = isLoading ? 'auto' : 'smooth';
    scrollToBottom(behavior);
  }, [messages, isLoading]);

  const staffAlertSentRef = useRef(false);
  // Tipo del escalamiento que disparó la alerta (para tipificar el motivo en CRM Nexus
  // cuando el cliente entrega sus datos después).
  const escalationKindRef = useRef<'quote' | 'staff' | 'gerencia' | null>(null);
  // Takeover UX: el aviso de "un asesor ya está atendiendo" se mostraba en CADA mensaje y el cliente
  // lo vivía como un bucle ("cada que te hablo me sale eso"). Estas banderas lo limitan a una vez.
  const staffNoticeShownRef = useRef(false);
  const staffNoticeAtRef = useRef<string | null>(null);
  const lastAutoAckRef = useRef(0);
  const lastStaffMsgAtRef = useRef(0);
  const contactAlertSentRef = useRef(false);

  // Temporizadores de inactividad: recordatorio (3 min) y oferta de llamada comercial (8 min)
  const idleReminderRef = useRef<NodeJS.Timeout | null>(null);
  const idleOfferRef = useRef<NodeJS.Timeout | null>(null);
  const idleReminderSentRef = useRef(false); // recordatorio ya enviado esta sesión (una sola vez)
  const idleOfferMadeRef = useRef(false);    // oferta de llamada ya enviada esta sesión (una sola vez)
  const idleLastUserAtRef = useRef(Date.now()); // timestamp del último mensaje del usuario
  const pendingCallRequest = useRef(false);  // el cliente respondió "sí" a la oferta de llamada por inactividad
  // Marca de tiempo de la solicitud humana: el barrido SLA (api/staff-sla-sweep.js) la usa
  // para saber cuánto lleva esperando el cliente.
  const escalationAtRef = useRef<string | null>(null);
  // Alerta al equipo del cliente — SOLO escalamiento real (Novedades Chatbot 8):
  // una pregunta de precio NO es escalamiento (el bot la responde); se alerta cuando el
  // cliente pide explícitamente una cotización formal o hablar con una persona, UNA vez
  // por conversación (antes: cada mensaje con "precio/whatsapp/…" disparaba Telegram +
  // Email + WhatsApp + SMS, dos veces — esa era la duplicación que veía el equipo).
  const checkAndTriggerWhatsAppAlert = async (
    textText: string
  ): Promise<{ fired: boolean; confirmed: boolean; type?: 'quote' | 'staff'; gerencia?: boolean }> => {
    if (staffAlertSentRef.current) return { fired: false, confirmed: false };
    const lowercaseText = textText.toLowerCase();
    // mantiene la MISMA política que api/turn-text.js detectEscalation() — sincronizarlas
    // 2026-10-15: fuera los sustantivos de FAQ (atencion/atención/contacto/telefono/whatsapp):
    // una pregunta de UBICACIÓN se responde (macro del training), no se escala a un humano.
    // El botón "Contactar Ventas" sigue escalando por 'representante'/'comunicame'.
    // 2026-12-11 (cliente): 'gerente/gerencia' entra como RUTA DE MAYOR PRIORIDAD.
    const formalQuoteKeywords = ['cotiz', 'presupuesto', 'budget', 'quote'];
    const staffKeywords = ['asesor', 'humano', 'human', 'agente', 'agent', 'staff', 'llamar', 'call me', 'speak to someone', 'talk to someone', 'hablar con alguien', 'hablar con una persona', 'persona real', 'ejecutivo', 'vendedor', 'representante', 'comunicame', 'comunícame', 'me contacte', 'me contacten', 'que me llame', 'que me llames', 'urgente', 'urgencia', 'emergencia', 'gerente', 'gerencia', 'gerente comercial', 'gerencia comercial', 'director comercial'];
    const gerenciaKeywords = ['gerente', 'gerencia', 'director comercial', 'responsable comercial'];

    const isQuote = formalQuoteKeywords.some(kw => lowercaseText.includes(kw));
    const isStaff = staffKeywords.some(kw => lowercaseText.includes(kw));
    if (!isQuote && !isStaff) return { fired: false, confirmed: false };
    staffAlertSentRef.current = true;

    // Priorización comercial (cliente): hablar con un humano (y en especial gerencia)
    // gana sobre la cotización. Una sola ruta de atención.
    const isGerencia = gerenciaKeywords.some(kw => lowercaseText.includes(kw));
    const escalationType: 'quote' | 'staff' = isStaff ? 'staff' : 'quote';
    escalationKindRef.current = isGerencia ? 'gerencia' : escalationType;
    const waitingSince = new Date().toISOString();
    escalationAtRef.current = waitingSince;

    console.log(`[Escalation] ${escalationType}${isGerencia ? '/gerencia' : ''} intent detected. Firing Telegram + Email + WhatsApp + SMS (once per conversation).`);

    // Contexto para el equipo: los últimos turnos, no sólo la última línea (queja del cliente:
    // "no se notifica con suficiente información de la interacción").
    const transcript = messages.slice(-6).map((m) => ({ role: m.role, text: m.text }));

    // Fire unified escalation (all 4 channels server-side). El Twilio heredado se quitó:
    // duplicaba el aviso de WhatsApp con el mismo contenido.
    // ── Verificación real de entrega (cliente): el bot solo dice "ya avisé" si el
    // servidor confirmó al menos un raíl. El resultado alimenta la confirmación que
    // sendMessageInner agrega DENTRO de la respuesta de la IA.
    let confirmed = false;
    try {
      const escRes = await triggerEscalation({
        type: escalationType,
        priority: 'high',
        customerName: extractedPii?.name || 'Cliente',
        customerPhone: extractedPii?.phone || '',
        customerEmail: extractedPii?.email || '',
        message: textText,
        brand: brandId || 'unitec',
        sessionId: conversationId || '',
        transcript,
        pageUrl: typeof window !== 'undefined' ? window.location.href : '',
        waitingSince,
        subtype: isGerencia ? 'gerencia' : undefined,
      });
      const results: any = (escRes && (escRes as any).results) || {};
      const rails = Object.values(results).filter(
        (r: any) => r && typeof r === 'object' && r.success === true
      );
      confirmed = Boolean(escRes?.success) || rails.length > 0;
    } catch (e) {
      console.error('Escalation failed:', e);
    }

    // La sesión DEBE quedar como "asesor solicitado": hasta ahora el escalamiento automático
    // disparaba los avisos pero nunca marcaba el estado (sólo lo hacía el botón manual), así que
    // el monitor de "staff solicitado" del panel no las veía nunca.
    if (conversationId) {
      requestIntervention(
        conversationId,
        isGerencia
          ? 'SOLICITUD GERENCIA COMERCIAL (automática)'
          : escalationType === 'quote' ? 'Solicitud de cotización (automática)' : 'Cliente pidió un asesor (automático)',
        'high'
      ).catch((e) => console.warn('requestIntervention from escalation failed:', e));
    }

    // ── Una sola respuesta por solicitud (Novedades 2026-12-11) ─────────────────────
    // Las burbujas fijas de "ya avisé" y "dame tu WhatsApp" se ELIMINAN: pintaban DOS
    // mensajes encima de la respuesta de la IA y ejecutaban protocolos en paralelo.
    // La IA responde UNA vez (pautas + training); la confirmación de notificación y la
    // pregunta de captura se agregan DENTRO de esa burbuja (sendMessageInner) y solo
    // si la IA no las incluyó por su cuenta.
    // La bandera de captura se conserva para persistir los datos que el cliente dé.
    if ((isQuote || isStaff) && !extractedPii?.phone && !phoneAlreadyAsked.current) {
      phoneAlreadyAsked.current = true;
      pendingPhoneRequest.current = true;
    }

    return { fired: true, confirmed, type: escalationType, gerencia: isGerencia };
  };

  // Show auto-reply to user after escalation — keeps them engaged while staff responds
  const showEscalationAutoReply = (type: 'quote' | 'staff') => {
    const isEn = language === 'en';
    const waLink = 'https://wa.me/573142332147';
    const replyText = isEn
      ? type === 'quote'
        ? `💰 I've forwarded your quote request to our sales team. An agent will respond shortly. For immediate attention, message us on WhatsApp: ${waLink}`
        : `🧑‍💼 I've notified our staff. Someone will take over this conversation shortly. For urgent matters, WhatsApp: ${waLink}`
      : type === 'quote'
        ? `💰 He enviado tu solicitud de cotización a nuestro equipo de ventas. Un asesor te responderá en breve. Para atención inmediata, escríbenos por WhatsApp: ${waLink}`
        : `🧑‍💼 He notificado a nuestro equipo. Alguien tomará esta conversación en breve. Para urgencias, WhatsApp: ${waLink}`;

    // Contacto a demanda: se pide el WhatsApp UNA sola vez, en el momento en que el
    // visitante pide cotización (así el dato se consigue cuando tiene valor para él).
    const needsPhone = type === 'quote' && !extractedPii?.phone && !phoneAlreadyAsked.current;
    const phoneAsk = isEn
      ? 'To send you the exact quote, may I have your WhatsApp number? (or type "later")'
      : 'Para enviarte la cotización exacta, ¿me compartes tu número de WhatsApp? (o escribe "después")';
    if (needsPhone) {
      phoneAlreadyAsked.current = true;
      pendingPhoneRequest.current = true;
    }

    setMessages(prev => [...prev, {
      id: `escalation-${Date.now()}`,
      role: 'model',
      text: needsPhone ? `${replyText}\n\n${phoneAsk}` : replyText,
      timestamp: new Date().toISOString(),
    }]);
  };

  const ensureSession = async () => {
    if (conversationIdRef.current) return conversationIdRef.current;
    const storageKey = `unitec_chat_conversation_id_${brandId || 'unitec'}`;
    const timestampKey = `unitec_chat_session_time_${brandId || 'unitec'}`;
    let existingId = typeof window !== 'undefined' ? localStorage.getItem(storageKey) : null;
    const lastSessionTime = typeof window !== 'undefined' ? localStorage.getItem(timestampKey) : null;
    const expired = !lastSessionTime || (Date.now() - parseInt(lastSessionTime, 10) > 12 * 60 * 60 * 1000);
    if (!existingId || expired) {
      existingId = await createConversation(
        brandId || 'unitec',
        language,
        'web',
        { userAgent: navigator.userAgent, ipAddress: 'unknown' }
      );
      if (typeof window !== 'undefined') {
        localStorage.setItem(storageKey, existingId);
        localStorage.setItem(timestampKey, Date.now().toString());
      }
    }
    conversationIdRef.current = existingId;
    setCurrentChatSessionId(existingId);
    setConversationId(existingId);
    return existingId;
  };

  // Prewarm: crea/restaura la sesión en cuanto el visitante empieza a escribir,
  // para que el primer envío no espere la escritura en Firestore.
  // (ensureSession sigue await-eándose en el envío como respaldo).
  const sessionPrewarmRef = useRef(false);
  const prewarmSession = () => {
    if (sessionPrewarmRef.current || conversationIdRef.current) return;
    sessionPrewarmRef.current = true;
    ensureSession().catch(() => { sessionPrewarmRef.current = false; });
  };

  const sendMessageInner = async (text: string) => {
    if (!text.trim() || isLoading) return;
    const activeSessionId = await ensureSession().catch(() => conversationIdRef.current);
    
    // Clear previous errors
    setError(null);

    const userMsg: Message = {
      id: Date.now().toString(),
      role: 'user',
      text: text,
      timestamp: new Date(),
      skipFirestore: true
    };

    setMessages(prev => [...prev, userMsg]);
    setInputText('');

    // ── Reiniciar temporizador de inactividad ──
    // Cualquier mensaje del usuario cancela recordatorio y oferta de llamada.
    if (idleReminderRef.current) { clearTimeout(idleReminderRef.current); idleReminderRef.current = null; }
    if (idleOfferRef.current) { clearTimeout(idleOfferRef.current); idleOfferRef.current = null; }
    idleLastUserAtRef.current = Date.now();
    // Los flags "ya enviado" se mantienen para evitar duplicados; se vuelve a programar
    // pero no se dispara nada nuevo si ya se envió recordatorio u oferta esta sesión.

    // ── Contacto a demanda: si la IA pidió el contacto, este mensaje es su respuesta ──
    if (pendingPhoneRequest.current) {
      pendingPhoneRequest.current = false;
      // Solo se consume si la IA acababa de pedir el contacto. Sin esta guarda, un mensaje
      // cualquiera se "masticaba" como respuesta a una pregunta de teléfono que nadie hizo.
      if (phoneAskedByBotRef.current) {
        const skip = /^(no|despu[eé]s|luego|saltar|skip|n|no gracias)$/i.test(text.trim());
        const phoneMatch = text.match(/(\+?\d[\d\s\-().]{6,})/);
        // Captura única de datos (cliente): nombre + WhatsApp + ciudad, una sola vez,
        // reutilizando lo que el cliente ya haya dado (merged, sin pisar lo existente).
        const city = extractCity(text);
        const namePart = !extractedPii?.name ? explicitName(text) : '';
        if (!skip && (phoneMatch || city || namePart)) {
          const merged: any = { ...(extractedPii || {}) };
          if (phoneMatch && !merged.phone) merged.phone = phoneMatch[1].trim();
          if (city && !merged.city) merged.city = city;
          if (namePart && !merged.name) merged.name = namePart.charAt(0).toUpperCase() + namePart.slice(1);
          setExtractedPii(merged);
          if (conversationId) extractCustomerData(conversationId, merged).catch(console.warn);
          // Acuse SIN prometer contacto humano (cliente: nunca afirmar una gestión no
          // confirmada): solo se confirma el guardado del dato.
          const ack = language === 'en'
            ? phoneMatch ? "Got it! Your WhatsApp is saved — we'll send your quote there. Anything else I can check?"
              : 'Thanks for the info! Anything else I can check for you?'
            : phoneMatch ? '¡Listo! Guardé tu WhatsApp para la cotización. ¿Algo más que quieras consultar?'
              : '¡Gracias por la información! ¿Algo más que quieras consultar?';
          setMessages(prev => [...prev, { id: Date.now().toString(), role: 'model', text: ack, timestamp: new Date(), skipFirestore: true }]);
          recordOnboardingTurn(conversationId, text, ack, 'phone', brandId).catch(() => {});
          // La alerta original salió sin teléfono: el equipo recibe los datos en cuanto el cliente los da
          // (es exactamente el "no había usuario" del aviso que abrió este trabajo).
          if (phoneMatch && staffAlertSentRef.current) {
            triggerEscalation({
              type: 'contact',
              priority: 'medium',
              customerName: merged.name || '',
              customerPhone: merged.phone || '',
              customerEmail: merged.email || '',
              city: merged.city || '',
              // El motivo llega tipificado a CRM Nexus: si la conversación nació pidiendo
              // gerencia, la oportunidad se clasifica "SOLICITUD GERENCIA COMERCIAL".
              motivo: escalationKindRef.current === 'gerencia' ? 'SOLICITUD GERENCIA COMERCIAL' : undefined,
              message: `El cliente compartió su WhatsApp: ${merged.phone}${merged.city ? ` · Ciudad: ${merged.city}` : ''}`,
              brand: brandId || 'unitec',
              sessionId: conversationId || '',
              transcript: messages.slice(-4).map((m) => ({ role: m.role, text: m.text })),
            }).catch(console.error);
          }
          return;
        }
      }
      phoneAskedByBotRef.current = false;
      // dijo "después" o no parece un número: se ignora y el flujo sigue normal
    // ── Oferta de llamada por inactividad: el cliente aceptó "sí" a la llamada comercial ──
    if (pendingCallRequest.current) {
      pendingCallRequest.current = false;
      phoneAskedByBotRef.current = false;
      const skip = /^(no|despu[eé]s|luego|saltar|skip|n|no gracias)$/i.test(text.trim());
      const phoneMatch = text.match(/(\+?\d[\d\s\-().]{6,})/);
      const city = extractCity(text);
      const namePart = !extractedPii?.name ? explicitName(text) : '';
      if (!skip && (phoneMatch || city || namePart)) {
        const merged: any = { ...(extractedPii || {}) };
        if (phoneMatch && !merged.phone) merged.phone = phoneMatch[1].trim();
        if (city && !merged.city) merged.city = city;
        if (namePart && !merged.name) merged.name = namePart.charAt(0).toUpperCase() + namePart.slice(1);
        setExtractedPii(merged);
        if (conversationId) extractCustomerData(conversationId, merged).catch(console.warn);
        const ack = language === 'en'
          ? 'Perfect! I have saved your name, WhatsApp and city. A sales advisor will call you shortly.'
          : '¡Perfecto! He guardado tu nombre, WhatsApp y ciudad. Un asesor comercial te llamará en breve.';
        setMessages(prev => [...prev, { id: Date.now().toString(), role: 'model', text: ack, timestamp: new Date(), skipFirestore: true }]);
        recordOnboardingTurn(conversationId, text, ack, 'phone', brandId).catch(() => {});
        triggerEscalation({
          type: 'contact',
          priority: 'medium',
          customerName: merged.name || '',
          customerPhone: merged.phone || '',
          customerEmail: merged.email || '',
          city: merged.city || '',
          motivo: 'Solicitud de llamada comercial por inactividad',
          message: `El cliente aceptó una llamada comercial por inactividad: ${merged.name || 'sin nombre'} · ${merged.phone || 'sin teléfono'}${merged.city ? ` · Ciudad: ${merged.city}` : ''}`,
          brand: brandId || 'unitec',
          sessionId: conversationId || '',
          transcript: messages.slice(-4).map((m) => ({ role: m.role, text: m.text })),
        }).catch(console.error);
        return;
      }
      phoneAskedByBotRef.current = false;
      // dijo "no" o no dio datos de contacto: se ignora y el flujo sigue normal
    }
    }

    // ── Bienvenida de 1 paso ───────────────────────────────────────────────────
    // El primer mensaje del visitante ya es su necesidad: se responde de inmediato.
    // Novedades Chatbot 8: NO se interpreta ese primer mensaje como su nombre; el nombre
    // solo se usa si lo escribió explícitamente ("me llamo X" / "mi nombre es X" / "soy X").
    // El teléfono se pide después y únicamente cuando se va a escalar la cotización.
    if (onboardingStage === 'name') {
      const captured = explicitName(text);
      setOnboardingStage('ready');

      if (captured) {
        const pretty = captured.charAt(0).toUpperCase() + captured.slice(1);
        setExtractedPii(prev => {
          const merged = { ...(prev || {}), name: pretty } as typeof prev;
          if (conversationId) extractCustomerData(conversationId, merged).catch(console.warn);
          return merged;
        });
        const ack = language === 'en'
          ? `Nice to meet you, ${pretty}! Tell me, what product are you looking for or what do you need a quote for?`
          : `¡Un gusto conocerte, ${pretty}! Cuéntame, ¿qué producto buscas o qué necesitas cotizar?`;
        setMessages(prev => [...prev, { id: Date.now().toString(), role: 'model', text: ack, timestamp: new Date(), skipFirestore: true }]);
        recordOnboardingTurn(conversationId, text, ack, 'name', brandId).catch(() => {});
        return;
      }

      // Sin nombre explícito: la IA responde su consulta. No se inventa un nombre
      // ("Cliente") ni se cuenta dos veces el mensaje (lo registra /api/chat).
    }

    if (sessionStatus === 'human_assigned') {
      try {
        if (conversationId) {
          await addMessage(conversationId, {
            id: userMsg.id,
            role: 'user',
            text: userMsg.text,
          });
          checkAndTriggerWhatsAppAlert(text).catch(() => {});

          // ── Identidad durante el takeover ─────────────────────────────────────
          // Esta rama antes devolvía ANTES de extraer nada: la clienta escribió su nombre y su
          // teléfono mientras la atendían y el doc quedó sin ellos ("mira lo que me dice la cliente
          // que dejó el teléfono"). Se extrae aquí, en el camino vivo.
          const takeoverName = explicitName(text);
          const takeoverPhone = text.match(/(\+?\d[\d\s\-().]{6,})/);
          const takeoverCity = extractCity(text);
          if (takeoverName || takeoverPhone || takeoverCity) {
            const merged: any = {
              ...(extractedPii || {}),
              ...(takeoverName ? { name: takeoverName.charAt(0).toUpperCase() + takeoverName.slice(1) } : {}),
              ...(takeoverPhone ? { phone: takeoverPhone[1].trim() } : {}),
              ...(takeoverCity ? { city: takeoverCity } : {}),
            };
            setExtractedPii(merged);
            extractCustomerData(conversationId, merged).catch(console.warn);
            if (takeoverPhone && !contactAlertSentRef.current) {
              contactAlertSentRef.current = true;
              triggerEscalation({
                type: 'contact',
                priority: 'medium',
                customerName: merged.name || '',
                customerPhone: merged.phone || '',
                customerEmail: merged.email || '',
                city: merged.city || '',
                message: `Datos del cliente durante la conversación: ${merged.name || 'sin nombre'} · ${merged.phone || 'sin teléfono'}${merged.city ? ` · ${merged.city}` : ''}`,
                brand: brandId || 'unitec',
                sessionId: conversationId,
                transcript: messages.slice(-4).map((m) => ({ role: m.role, text: m.text })),
              }).catch(console.error);
            }
          }

          markStaffNotice(conversationId).catch(() => {});
        }
      } catch (e) {
        console.warn('Failed to save user message during takeover:', e);
      }

      // Aviso de takeover: con un asesor asignado la IA no responde a propósito. ANTES se repetía el
      // MISMO párrafo en cada mensaje y el cliente lo vivía como un bucle. Ahora: UNA vez por
      // conversación (bandera persistida, sobrevive recargas) y después un acuse breve y DISTINTO,
      // espaciado 3 min y en silencio si el asesor acaba de escribir.
      const noticeAlreadyShown = staffNoticeShownRef.current || Boolean(staffNoticeAtRef.current);
      if (!noticeAlreadyShown) {
        staffNoticeShownRef.current = true;
        setMessages(prev => [...prev, {
          id: `handoff-notice-${Date.now()}`,
          role: 'model',
          text: language === 'en'
            ? `🧑‍💼 An advisor from our team is handling this conversation — your message was recorded and they will reply right here. No need to send it again 🙂 More info: ${companySite}`
            : `🧑‍💼 Un asesor del equipo ya está atendiendo esta conversación: tu mensaje quedó registrado y te responderá por aquí. No necesitas repetirlo 🙂 Más información: ${companySite}`,
          timestamp: new Date(),
          // 2026-10-15: SÍ se guarda — el cierre de la conversación y lo que el cliente vio deben
          // quedar en el registro para la evaluación (antes se pintaba y no quedaba en ninguna parte).
        }]);
      } else {
        const nowMs = Date.now();
        const staffJustWrote = lastStaffMsgAtRef.current > 0 && nowMs - lastStaffMsgAtRef.current < 3 * 60 * 1000;
        const tooSoon = nowMs - lastAutoAckRef.current < 3 * 60 * 1000;
        if (!staffJustWrote && !tooSoon) {
          lastAutoAckRef.current = nowMs;
          const lines = language === 'en'
            ? ['Got it — passed it to the advisor handling your chat 🙌',
               'Noted, thank you. The advisor will answer you right here.',
               'Thank you, your message is registered. The advisor is still with you.']
            : ['¡Listo! Ya quedó con el asesor que te está atendiendo 🙌',
               'Anotado, gracias. El asesor te responde por aquí mismo.',
               'Gracias, tu mensaje quedó registrado. El asesor sigue contigo.'];
          setMessages(prev => [...prev, {
            id: `waiting-ack-${Date.now()}`,
            role: 'model',
            text: lines[Math.floor(Math.random() * lines.length)],
            timestamp: new Date(),
            skipFirestore: true,
          }]);
        }
      }
      return;
    }

    // ── Reapertura (política 2026-10-15) ───────────────────────────────────────
    // Si el bot se despidió y el cliente VUELVE a escribir, la conversación se reabre: un
    // mensaje real no puede quedar dentro de una sesión ya cerrada (el panel deja de mirarla).
    if (sessionStatus === 'completed' && conversationId) {
      updateSessionStatus(conversationId, 'active', undefined, { reopenedAt: new Date().toISOString() })
        .catch((e) => console.warn('session reopen failed:', e));
      bumpSessionCounter(conversationId, 'reopened').catch(() => {});
    }

    // ── Despedida educada (política 2026-10-15, decisión del owner) ─────────────
    // Si el cliente deja claro que no quiere nada más y el BOT es quien atiende (activo, sin
    // asesor en camino ni en el chat), se despide con el sitio web de la compañía y la
    // conversación se cierra con datos (closedBy + contador + resumen). Los mensajes quedan
    // grabados por el efecto de guardado de siempre (sin skipFirestore).
    if (sessionStatus === 'active') {
      const closing = detectClosing(text);
      if (closing.isClosing) {
        const goodbye = language === 'en'
          ? `My pleasure! I'm here whenever you need 🙌\nYou can see our full portfolio and reach the team here: ${companySite} or on WhatsApp: ${companyWa}\nHave a great day! 👋`
          : `¡Con mucho gusto! Quedo atento cuando necesites 🙌\nPuedes ver todo nuestro portafolio y contactar al equipo aquí: ${companySite} o por WhatsApp: ${companyWa}\n¡Que tengas un excelente día! 👋`;
        const exitId = `polite-exit-${Date.now()}`;
        // `keepClosed` en LOS DOS mensajes del cierre: el guardado de mensajes reabría la sesión
        // que acabamos de cerrar (verificado en vivo: quedaba 'completed' → 'active').
        setMessages(prev => [...prev, {
          id: exitId,
          role: 'model',
          text: goodbye,
          timestamp: new Date(),
          keepClosed: true,
        } as any]);
        setIsLoading(false);
        if (conversationId) {
          // El mensaje del cliente en esta rama NO lo graba /api/chat (no se llama a la IA): se
          // escribe aquí para que el turno de cierre quede en la transcripción.
          try {
            await addMessage(conversationId, { id: userMsg.id, role: 'user', text, keepClosed: true } as any);
          } catch (e) { console.warn('polite exit: user turn not recorded', e); }
          updateSessionStatus(conversationId, 'completed', undefined, {
            closedBy: 'bot_polite_exit',
            closedPhrase: closing.phrase,
          }).catch((e) => console.warn('polite exit close failed:', e));
          bumpSessionCounter(conversationId, 'botClosed', 1).catch(() => {});
          summarizeSessionNow(conversationId).catch(console.error);
        }
        return;
      }
    }

    setIsLoading(true);

    // ponytail: watchdog — auto-reset isLoading after 30s if stuck (prevents permanent lock)
    const loadingWatchdog = setTimeout(() => {
      setIsLoading(false);
      console.warn('isLoading watchdog: force-reset after 30s timeout');
    }, 30000);

    try {
      // Una sola respuesta al cliente. La alerta al equipo sigue, pero no se
      // agrega una segunda burbuja encima de la respuesta de la IA: la promesa de
      // escalamiento se resuelve al final del stream y, si la entrega fue confirmada,
      // se agrega UNA línea de confirmación DENTRO de la misma burbuja.
      const escPromise = checkAndTriggerWhatsAppAlert(text);
      const history = messages.slice(1).map(m => ({
        role: m.role as 'user' | 'model',
        parts: [{ text: m.text }]
      }));

      const responseGenerator = sendMessageToGemini(
          text, 
          history,
          emergencyMode, 
          language,
          (toolName, result) => {
              if (toolName === 'book_appointment') {
                  setConfirmedDate(result.date || null);
                  setShowBookingConfirmation(true);
              } else if (toolName === 'send_email') {
                  setEmailSentTo(result.customerEmail || null);
                  setShowEmailConfirmation(true);
              } else if (toolName === 'email_conversation_to_admin') {
                  setEmailSentTo('Administrator');
                  setShowEmailConfirmation(true);
              } else if (toolName === 'extract_customer_info') {
                  setExtractedPii(prev => {
                    const merged = { ...prev, ...result };
                    // Persist PII immediately to Firestore
                    if (conversationId) {
                      extractCustomerData(conversationId, merged).catch((e: any) =>
                        console.warn('Failed to save customer PII:', e)
                      );
                    }
                    return merged;
                  });
                  if (result.intent_category) setIntentCategory(result.intent_category);
              } else if (toolName === 'end_conversation') {
                  if (conversationId) updateSessionStatus(conversationId, 'completed').catch(console.error);
                  if (conversationId) summarizeSessionNow(conversationId).catch(console.error);
                  // Force clear input/loading just in case
                  setIsLoading(false);
              } else if (toolName === 'generate_checkout_payment_link') {
                  console.log("Stripe payment link generated successfully:", result.paymentLink);
                  if (result.paymentLink) {
                      window.location.href = result.paymentLink;
                  }
              }
          },
          customGreeting,
          brandId
      );
      
      const botMsgId = (Date.now() + 1).toString();
      setMessages(prev => [...prev, {
        id: botMsgId,
        role: 'model',
        text: '', // Start empty for streaming
        timestamp: new Date(),
        skipFirestore: true
      }]);

      let fullText = '';
      
      for await (const chunk of responseGenerator) {
        // Server-sent clean replacement of the final text (capped replies are trimmed
        // to a clean sentence ending before the turn is recorded).
        if (chunk && typeof chunk === 'object' && (chunk as any).replace) {
          fullText = String((chunk as any).replace);
          setMessages(prev => prev.map(msg => 
            msg.id === botMsgId ? { ...msg, text: fullText } : msg
          ));
          continue;
        }
        const chunkText = typeof chunk === 'string' ? chunk : ((chunk as any)?.text || (chunk as any)?.candidates?.[0]?.content?.parts?.[0]?.text || '');
        fullText += chunkText;
        
        setMessages(prev => prev.map(msg => 
          msg.id === botMsgId ? { ...msg, text: fullText } : msg
        ));
      }
      // Nothing rendered (duplicate suppressed / empty stream): drop the empty bubble
      // instead of leaving a blank message in the conversation.
      if (!fullText.trim()) {
        setMessages(prev => prev.filter(m => m.id !== botMsgId));
        return;
      }

      // ── Confirmación + captura DENTRO de la respuesta de la IA (Novedades 2026-12-11) ─
      // Una sola burbuja por solicitud. Si el escalamiento disparó y la IA no preguntó por
      // el contacto, se agrega la pregunta de captura (gerencia/humano: nombre + WhatsApp +
      // ciudad; cotización: WhatsApp). "Ya avisé a un asesor" solo se agrega si
      // /api/notify-escalation confirmó al menos un raíl, y sin duplicar lo que la IA dijo.
      try {
        const escResult = await escPromise;
        if (escResult?.fired) {
          const alreadyAsksContact = /whatsapp|n[uú]mero|tel[eé]fono|phone|nombre completo|ciudad|de contacto/i.test(fullText);
          if (!alreadyAsksContact) {
            const askLine = escResult.gerencia || escResult.type === 'staff'
              ? (language === 'en'
                  ? "\n\nTo give you personalized attention and contact you directly, could you share your full name, WhatsApp number and city?"
                  : '\n\nPara brindarte una atención personalizada y que podamos contactarte, ¿nos compartes tu nombre completo, número de WhatsApp y ciudad?')
              : (language === 'en'
                  ? '\n\nTo send you the exact quote, may I have your WhatsApp number? (or type "later")'
                  : '\n\nPara enviarte la cotización exacta, ¿me compartes tu número de WhatsApp? (o escribe "después")');
            fullText += askLine;
            setMessages(prev => prev.map(msg => (msg.id === botMsgId ? { ...msg, text: fullText } : msg)));
          }
          if (escResult.confirmed && !/avis[eé]|notific|te contactar/i.test(fullText)) {
            const ackLine = language === 'en'
              ? "\n\n✅ I've let our team know — an advisor will contact you right here shortly."
              : '\n\n✅ Ya avisé a un asesor del equipo: te contactará por aquí en breve.';
            fullText += ackLine;
            setMessages(prev => prev.map(msg => (msg.id === botMsgId ? { ...msg, text: fullText } : msg)));
          }
        }
        phoneAskedByBotRef.current = /whatsapp|n[uú]mero|tel[eé]fono|phone|nombre completo|ciudad/i.test(fullText);
      } catch (e) {
        console.warn('Escalation ack append failed:', e);
      }
      // Simulate tool execution since the API doesn't support function calls
      if (fullText.includes('email_conversation_to_admin') || fullText.includes('transferencia electrónica')) {
          if (conversationId) {
             console.log("Auto-triggering staff intervention based on AI output");
             requestIntervention(conversationId, 'Asistencia solicitada por el Chatbot automáticamente', 'high').catch(console.warn);
             notifyStaffIntervention(conversationId, 'Asistencia solicitada por el Chatbot automáticamente', 'high').catch(console.warn);
          }
      }
        } catch (error: any) {
      console.error("Chat error:", error);
      
      const isConfigError = error.message?.includes('API_KEY_MISSING') || error.message?.includes('API key not valid');
      
      if (isConfigError) {
        setError(language === 'en' ? "Configuration Error: API Key is missing." : "Error de Configuración: Falta la API Key.");
      } else {
        // Log detailed error for diagnostics (never shown to customer)
        console.error('Chat error detail:', error.message || String(error));
        
        // Friendly message for customers - no technical details
        // Give a clear, actionable retry message. If escalations are enabled,
        // also surface the WhatsApp fallback so the customer is never stuck.
        let errorText = language === 'en'
          ? `Oops! I lost the connection for a moment. Please send your message again — I am here to help! If it keeps happening, reach us on WhatsApp: ${companyWa}`
          : `Ups, tuve un problema momentaneo con la conexion. Por favor envia tu mensaje de nuevo, estoy aqui para ayudarte! Si continua fallando, escribenos por WhatsApp: ${companyWa}`;

        // Show inline warning in chat history, but do not set global error to keep the input enabled for retry
        setMessages(prev => [...prev, {
          id: Date.now().toString(),
          role: 'model',
          text: errorText,
          timestamp: new Date()
        }]);
      }
      // Remove any empty pending bot messages if they exist
      setMessages(prev => prev.filter(m => m.text !== ''));
    } finally {
      clearTimeout(loadingWatchdog);
      setIsLoading(false);
    }
  };

  // Re-entrancy guard: blocks a same-tick double submit (React state `isLoading` lags one render).
  const handleSendMessage = async (text: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    try { await sendMessageInner(text); } finally { sendingRef.current = false; }
  };

  const getIcon = (name: string) => {
    switch(name) {
      case 'Box': return <Box size={16} />;
      case 'DollarSign': return <DollarSign size={16} />;
      case 'Hammer': return <Hammer size={16} />;
      case 'BookOpen': return <BookOpen size={16} />;
      case 'Truck': return <Truck size={16} />;
      case 'FileText': return <FileText size={16} />;
      case 'RefreshCcw': return <RefreshCcw size={16} />;
      case 'Percent': return <Percent size={16} />;
      case 'MapPin': return <MapPin size={16} />;
      default: return <Box size={16} />;
    }
  };

  // ===== NEW: Handle Request Human Intervention =====
  const handleRequestIntervention = async () => {
    if (!conversationId || !interventionReason.trim()) return;
    
    setIsRequestingIntervention(true);
    try {
      await requestIntervention(conversationId, interventionReason.trim(), 'high');
      // Fire unified escalation (Telegram + Email + WhatsApp + SMS)
      triggerEscalation({
        type: 'staff',
        priority: 'urgent',
        customerName: extractedPii?.name || 'Cliente',
        customerPhone: extractedPii?.phone || '',
        customerEmail: extractedPii?.email || '',
        message: interventionReason.trim(),
        brand: brandId || 'unitec',
        sessionId: conversationId,
      }).catch(console.error);
      await notifyStaffIntervention(conversationId, interventionReason.trim(), 'high');
      
      // Add system message to chat
      setMessages(prev => [...prev, {
        id: Date.now().toString(),
        role: 'model',
        text: language === 'en' 
          ? 'I have notified our team. A representative will join this conversation shortly.' 
          : 'He notificado a nuestro equipo. Un representante se unirá a esta conversación en breve.',
        timestamp: new Date()
      }]);
      
      setShowInterventionRequest(false);
      setInterventionReason('');
    } catch (e) {
      console.error('Failed to request intervention:', e);
      setMessages(prev => [...prev, {
        id: Date.now().toString(),
        role: 'model',
        text: language === 'en'
          ? 'Unable to connect to staff. Please try again or call us directly.'
          : 'No se puede conectar con el personal. Por favor inténtalo de nuevo o llámanos directamente.',
        timestamp: new Date()
      }]);
    } finally {
      setIsRequestingIntervention(false);
    }
  };


  // ===== Save & Summarize on Unload (Modal Close) =====
  const convRef = useRef(conversationId);
  const msgsRef = useRef(messages);
  
  useEffect(() => {
    convRef.current = conversationId;
    msgsRef.current = messages;
  }, [conversationId, messages]);

  useEffect(() => {
    const handleUnload = () => {
      const cid = convRef.current;
      const msgs = msgsRef.current;
      if (cid && msgs.length > 1) {
        // We use navigator.sendBeacon or fire-and-forget
        updateSessionStatus(cid, 'completed').catch(() => {});
        summarizeSessionNow(cid).catch(() => {});
      }
    };
    
    window.addEventListener('unload', handleUnload);
    return () => {
      window.removeEventListener('unload', handleUnload);
      handleUnload(); // Also trigger when the component unmounts
    };
  }, []);

  return (
    <div className="flex-1 flex flex-col min-h-0 relative">
      
      {/* Booking Confirmation Modal Overlay */}
      {showBookingConfirmation && (
        <div className="absolute inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-300">
            <div className="bg-white rounded-[40px] p-8 shadow-2xl border border-slate-100 max-w-xs w-full text-center animate-in zoom-in-95 duration-300">
                <div className="w-20 h-20 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto mb-6 ring-8 ring-emerald-50">
                    <CheckCircle2 size={40} />
                </div>
                <h3 className="text-xl font-black text-slate-900 mb-2 uppercase tracking-tight">{t.confirmed}</h3>
                <p className="text-slate-500 text-sm mb-6 leading-relaxed">
                    {t.bookingConfirmed}
                </p>
                {confirmedDate && (
                    <div className="bg-slate-50 rounded-2xl p-4 mb-8 border border-slate-100">
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">{t.appointmentDetails}</p>
                        <p className="text-slate-900 font-bold text-sm">{confirmedDate}</p>
                    </div>
                )}
                <button 
                    onClick={() => setShowBookingConfirmation(false)}
                    className="w-full py-4 bg-slate-900 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-slate-800 transition-all active:scale-95"
                >
                    {t.greatThanks}
                </button>
            </div>
        </div>
      )}

      {/* Email Confirmation Modal Overlay */}
      {showEmailConfirmation && (
        <div className="absolute inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-300">
            <div className="bg-white rounded-[40px] p-8 shadow-2xl border border-slate-100 max-w-xs w-full text-center animate-in zoom-in-95 duration-300">
                <div className="w-20 h-20 bg-blue-100 text-blue-600 rounded-full flex items-center justify-center mx-auto mb-6 ring-8 ring-blue-50">
                    <CheckCircle2 size={40} />
                </div>
                <h3 className="text-xl font-black text-slate-900 mb-2 uppercase tracking-tight">{language === 'en' ? 'Email Sent!' : '¡Correo Enviado!'}</h3>
                <p className="text-slate-500 text-sm mb-6 leading-relaxed">
                    {language === 'en' ? 'The requested files have been sent.' : 'Los archivos solicitados han sido enviados.'}
                </p>
                {emailSentTo && (
                    <div className="bg-slate-50 rounded-2xl p-4 mb-8 border border-slate-100">
                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">{language === 'en' ? 'Sent to' : 'Enviado a'}</p>
                        <p className="text-slate-900 font-bold text-sm truncate">{emailSentTo}</p>
                    </div>
                )}
                <button 
                    onClick={() => setShowEmailConfirmation(false)}
                    className="w-full py-4 bg-slate-900 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-slate-800 transition-all active:scale-95"
                >
                    {t.greatThanks}
                </button>
            </div>
        </div>
      )}

      {/* Payment Simulation Modal Overlay */}
      {showPaymentSimulation && (
        <div className="absolute inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-300">
          <div className="bg-white rounded-[40px] p-8 shadow-2xl border border-slate-100 max-w-sm w-full animate-in zoom-in-95 duration-300 text-left">
            {paymentSuccess ? (
              <div className="text-center py-6 animate-in fade-in duration-500">
                <div className="w-20 h-20 bg-emerald-100 text-emerald-600 rounded-full flex items-center justify-center mx-auto mb-6 ring-8 ring-emerald-50">
                  <CheckCircle2 size={40} />
                </div>
                <h3 className="text-2xl font-black text-slate-900 mb-2 uppercase tracking-tight">
                  {language === 'en' ? 'Payment Successful' : 'Pago Exitoso'}
                </h3>
                <p className="text-slate-500 text-sm mb-6 leading-relaxed">
                  {language === 'en' 
                    ? 'Thank you for your order! Your payment has been processed securely via Stripe.' 
                    : '¡Gracias por su compra! Su pago ha sido procesado de forma segura a través de Stripe.'}
                </p>
                <div className="bg-slate-50 rounded-2xl p-4 mb-8 border border-slate-100 text-left">
                  <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">{language === 'en' ? 'Amount Paid' : 'Monto Pagado'}</p>
                  <p className="text-emerald-600 font-extrabold text-xl">${paymentAmount.toFixed(2)} USD</p>
                  <p className="text-[10px] text-slate-400 mt-2">{language === 'en' ? 'Receipt sent to:' : 'Recibo enviado a:'} {paymentEmail}</p>
                </div>
                <button 
                  onClick={() => {
                    setShowPaymentSimulation(false);
                    setPaymentSuccess(false);
                    setMessages(prev => [...prev, {
                      id: Date.now().toString(),
                      role: 'user',
                      text: language === 'en' 
                        ? 'I have completed my payment. Thank you!' 
                        : 'Ya realicé mi pago. ¡Muchas gracias!',
                      timestamp: new Date()
                    }]);
                  }}
                  className="w-full py-4 bg-emerald-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-emerald-700 transition-all active:scale-95 shadow-lg shadow-emerald-600/20"
                >
                  {language === 'en' ? 'Back to Chat' : 'Volver al Chat'}
                </button>
              </div>
            ) : (
              <div>
                <div className="flex items-center justify-between mb-6 border-b border-gray-100 pb-4">
                  <div className="flex items-center gap-2">
                    <span className="font-extrabold text-slate-900 tracking-tight text-lg">stripe</span>
                    <span className="bg-slate-100 text-slate-600 text-[10px] px-2 py-0.5 rounded font-bold uppercase tracking-wider">Test Mode</span>
                  </div>
                  <button 
                    onClick={() => setShowPaymentSimulation(false)}
                    className="text-slate-400 hover:text-slate-600 text-sm font-bold"
                  >
                    {language === 'en' ? 'Cancel' : 'Cancelar'}
                  </button>
                </div>
                
                <div className="mb-6">
                  <p className="text-xs text-slate-400 mb-1">{language === 'en' ? 'Pay UNITEC USA DESIGN' : 'Pagar a UNITEC USA DESIGN'}</p>
                  <p className="text-3xl font-black text-slate-900 tracking-tight">${paymentAmount.toFixed(2)} <span className="text-sm font-bold text-slate-400">USD</span></p>
                </div>

                <div className="space-y-4">
                  <div className="hidden">
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">{language === 'en' ? 'Email Address' : 'Correo Electrónico'}</label>
                    <input 
                      type="email" 
                      value={paymentEmail} 
                      onChange={(e) => setPaymentEmail(e.target.value)}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none focus:border-brand-500" 
                      placeholder="email@example.com"
                    />
                  </div>
                  
                  <div>
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">{language === 'en' ? 'Card Information' : 'Información de Tarjeta'}</label>
                    <div className="relative">
                      <input 
                        type="text" 
                        value="4242 4242 4242 4242" 
                        readOnly
                        className="w-full pl-10 pr-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none text-slate-600 font-medium" 
                      />
                      <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                        <CreditCard size={16} />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2 mt-2">
                      <input 
                        type="text" 
                        value="12 / 29" 
                        readOnly
                        className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm text-center text-slate-600" 
                      />
                      <input 
                        type="text" 
                        value="123" 
                        readOnly
                        className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm text-center text-slate-600" 
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1.5">{language === 'en' ? 'Cardholder Name' : 'Nombre en Tarjeta'}</label>
                    <input 
                      type="text" 
                      value={paymentName} 
                      onChange={(e) => setPaymentName(e.target.value)}
                      className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none focus:border-brand-500" 
                      placeholder="Jane Doe"
                    />
                  </div>

                  <button 
                    disabled={isPaying}
                    onClick={() => {
                      setIsPaying(true);
                      setTimeout(() => {
                        setIsPaying(false);
                        setPaymentSuccess(true);
                      }, 2000);
                    }}
                    className="w-full mt-6 py-4 bg-brand-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-brand-700 transition-all active:scale-95 flex items-center justify-center gap-2 shadow-lg shadow-brand-600/20"
                  >
                    <Lock size={12} />
                    {isPaying 
                      ? (language === 'en' ? 'Processing...' : 'Procesando...') 
                      : `${language === 'en' ? 'Pay' : 'Pagar'} $${paymentAmount.toFixed(2)}`}
                  </button>

                  <p className="text-[10px] text-slate-400 text-center mt-4">
                    {language === 'en' ? 'Secured by Stripe -  Powered by Walio' : 'Seguridad por Stripe -  Potenciado por Walio'}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      )}


      {/* Messages Area */}
      <div 
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-y-auto p-4 space-y-6 no-scrollbar relative scroll-smooth bg-[#efeae2]"
        style={{
          backgroundImage: `url("https://user-images.githubusercontent.com/15075759/28719144-86dc0f70-73b1-11e7-911d-60d70fcded21.png")`,
          backgroundSize: 'contain',
          backgroundBlendMode: 'overlay',
          backgroundColor: '#efeae2'
        }}
      >
          <div className="mb-8 bg-white/95 rounded-3xl p-6 shadow-md border border-slate-200/60 max-w-md mx-auto text-left relative overflow-hidden backdrop-blur-md">
            {/* Header/Banner decorative WhatsApp top bar */}
            <div className="absolute top-0 left-0 right-0 h-2 bg-[#128c7e]" />
            <div className="flex items-center gap-3.5 mb-4 mt-2">
              <div className="w-12 h-12 rounded-full bg-[#efeae2] flex items-center justify-center border border-slate-200">
                <svg className="w-7 h-7 text-[#25d366] fill-current" viewBox="0 0 24 24">
                  <path d="M12.012 2.25c-5.38 0-9.75 4.37-9.75 9.75 0 1.72.45 3.33 1.24 4.74L2.25 21.75l5.16-1.35a9.69 9.69 0 0 0 4.6 1.15c5.38 0 9.75-4.37 9.75-9.75s-4.37-9.75-9.75-9.75zm0 17.65c-1.59 0-3.14-.42-4.51-1.22l-.32-.19-3.08.81.82-3.01-.21-.33a7.86 7.86 0 0 1-1.2-4.21c0-4.33 3.52-7.85 7.85-7.85s7.85 3.52 7.85 7.85-3.52 7.85-7.85 7.85zM15.97 13.9c-.21-.11-1.24-.61-1.43-.68-.19-.07-.33-.11-.47.1-.14.21-.55.69-.67.83-.12.14-.24.16-.45.05a5.69 5.69 0 0 1-1.68-1.04 6.27 6.27 0 0 1-1.16-1.44c-.12-.21-.01-.33.09-.44.1-.1.21-.24.31-.36.1-.12.14-.2.21-.34.07-.14.03-.26 0-.36-.03-.1-.33-.8-.45-1.09-.12-.28-.24-.24-.33-.24h-.29c-.1 0-.27.04-.41.19a3.13 3.13 0 0 0-.98 2.33c0 1.37.99 2.69 1.13 2.87.14.19 1.95 2.98 4.73 4.17.66.28 1.17.45 1.57.58.66.21 1.27.18 1.75.11.53-.08 1.63-.67 1.86-1.31.23-.64.23-1.19.16-1.3-.07-.11-.26-.17-.47-.28z"/>
                </svg>
              </div>
              <div>
                <h3 className="text-[17px] font-black text-slate-800 leading-tight">Asistente {brandId === 'unitec' ? 'UNITEC USA DESIGN' : 'Building Innovation'}</h3>
                <p className="text-xs font-semibold text-emerald-600 uppercase tracking-wider mt-0.5">{language === 'en' ? 'Easy to use / Online' : 'Fácil de usar / En línea'}</p>
              </div>
            </div>
            
            <p className="text-[13.5px] text-slate-600 leading-relaxed mb-4">
              {language === 'en' ? (
                <><strong>Hello! Welcome.</strong> We designed this chat to be as easy and familiar as using <strong>WhatsApp</strong>. You don't need any tech knowledge to use it:</>
              ) : (
                <><strong>¡Hola! Bienvenido.</strong> Hemos diseñado este chat para que sea tan fácil y familiar como usar <strong>WhatsApp</strong>. No necesitas saber tecnología para usarlo:</>
              )}
            </p>
            
            <div className="space-y-3 bg-[#f0f9ff]/70 border border-blue-100 rounded-2xl p-4 mb-4">
              <div className="flex gap-3">
                <span className="text-[15px] shrink-0">- </span>
                <p className="text-xs text-slate-600 leading-normal">
                  {language === 'en' ? (
                    <><strong>Type or Tap:</strong> Write your message at the bottom or simply tap one of the quick-action buttons.</>
                  ) : (
                    <><strong>Escribe o Presiona:</strong> Puedes escribir tu mensaje en la parte inferior o simplemente presionar uno de los botones de opciones rápidas.</>
                  )}
                </p>
              </div>
              <div className="flex gap-3">
                <span className="text-[15px] shrink-0">- </span>
                <p className="text-xs text-slate-600 leading-normal">
                  {language === 'en' ? (
                    <><strong>Instant Answers:</strong> Our intelligent assistant responds right away about products, stock and quotes.</>
                  ) : (
                    <><strong>Respuesta Instantánea:</strong> Nuestro asistente inteligente te responderá de inmediato sobre productos, stock y cotizaciones.</>
                  )}
                </p>
              </div>
              <div className="flex gap-3">
                <span className="text-[15px] shrink-0">- </span>
                <p className="text-xs text-slate-600 leading-normal">
                  {language === 'en' ? (
                    <><strong>Staff Support:</strong> If you need extra help, a member of our team can continue the conversation.</>
                  ) : (
                    <><strong>Atención del Personal:</strong> Si necesitas ayuda adicional, un asesor de nuestro equipo podrá continuar la conversación.</>
                  )}
                </p>
              </div>
            </div>

            <div className="text-center pt-2">
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">{language === 'en' ? 'Tap a button below or write a message to start' : 'Toca un botón de abajo o escribe un mensaje para comenzar'}</span>
            </div>
          </div>

        {messages
          .filter((msg, idx) => !(msg.role === 'model' && !msg.text && isLoading && idx === messages.length - 1))
          .map((msg, idx) => (
            <div 
              key={msg.id || `msg-${idx}`} 
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div className={`flex max-w-[85%] ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'} items-end gap-2`}>
                <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 shadow-sm ${
                  msg.role === 'user' ? 'bg-[#128c7e] text-white' : 'bg-[#075e54] text-white'
                }`}>
                  {msg.role === 'user' ? <User size={16} /> : <MessageSquare size={16} />}
                </div>
                <div 
                  className={`p-4 rounded-2xl shadow-sm ${
                    msg.role === 'user' 
                      ? 'bg-[#d9fdd3] text-slate-800 rounded-tr-none border border-[#c1f3b3]' 
                      : 'bg-white text-slate-800 rounded-tl-none border border-slate-200'
                  }`}
                >
                   <Markdown
                     components={{
                       h1: ({node, ...props}: any) => <h1 className="text-xl font-black mt-4 mb-2 tracking-tight" {...props} />,
                       h2: ({node, ...props}: any) => <h2 className="text-lg font-bold mt-4 mb-2 tracking-tight" {...props} />,
                       h3: ({node, ...props}: any) => <h3 className="text-base font-bold mt-3 mb-2" {...props} />,
                       p: ({node, ...props}: any) => <p className="mt-2 first:mt-0 text-[15px] leading-relaxed" {...props} />,
                       ul: ({node, ...props}: any) => <ul className="list-disc pl-5 mt-2 space-y-1" {...props} />,
                       ol: ({node, ...props}: any) => <ol className="list-decimal pl-5 mt-2 space-y-1" {...props} />,
                       li: ({node, ...props}: any) => <li className="text-[15px] leading-relaxed" {...props} />,
                       strong: ({node, ...props}: any) => <strong className={`font-bold ${msg.role === 'user' ? 'text-white' : 'text-slate-900'}`} {...props} />,
                       a: ({node, ...props}: any) => <a className="text-brand-600 underline hover:text-brand-700" target="_blank" rel="noopener noreferrer" {...props} />,
                     }}
                   >
                     {msg.text}
                   </Markdown>
                </div>
              </div>
            </div>
          ))}
        {isLoading && (messages[messages.length - 1]?.role === 'user' || (messages[messages.length - 1]?.role === 'model' && !messages[messages.length - 1]?.text)) && (
          <motion.div 
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex justify-start"
          >
             <div className="flex max-w-[85%] items-end gap-2">
                <div className="w-8 h-8 rounded-full bg-[#075e54] text-white flex items-center justify-center shrink-0 shadow-sm">
                  <MessageSquare size={16} />
                </div>
                <div className="px-4 py-3 bg-white rounded-2xl rounded-tl-none border border-slate-200 shadow-sm flex items-center gap-2">
                  <div className="flex gap-1.5">
                    {[0, 1, 2].map((i) => (
                      <motion.div
                        key={i}
                        animate={{ 
                          scale: [1, 1.2, 1],
                          opacity: [0.4, 1, 0.4]
                        }}
                        transition={{
                          duration: 1,
                          repeat: Infinity,
                          delay: i * 0.2,
                          ease: "easeInOut"
                        }}
                        className="w-1.5 h-1.5 bg-brand-400 rounded-full"
                      />
                    ))}
                  </div>
                  <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest ml-1">
                    {language === 'en' ? 'thinking' : 'pensando'}
                  </span>
                </div>
             </div>
          </motion.div>
        )}
        <div ref={messagesEndRef} className="h-4 w-full" />
      </div>

      {/* Input Area and Quick Actions remain the same... */}
      <div className="px-4 py-2 bg-white/50 backdrop-blur-sm border-t border-gray-50">
         <div className="flex gap-2 overflow-x-auto no-scrollbar pb-2 pt-1">
            {onboardingStage === 'ready' && quickActions.map(action => (
              <button
                key={action.id}
                onClick={() => handleSendMessage(action.message)}
                disabled={isLoading || !!error}
                className="flex items-center gap-2 whitespace-nowrap bg-white border border-brand-100 px-3 py-2 rounded-full text-xs font-medium text-brand-700 hover:bg-brand-50 hover:border-brand-300 transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {getIcon(action.iconName)}
                {action.title}
              </button>
            ))}
         </div>
      </div>

      {/* NEW: Request Human Intervention Button */}
      {brandId !== 'building' && sessionStatus === 'active' && !showInterventionRequest && onboardingStage === 'ready' && (
        <div className="px-4 pb-2 bg-white border-t border-gray-50">
          <button
            onClick={() => setShowInterventionRequest(true)}
            className="flex items-center gap-2 w-full justify-center py-2 bg-amber-50 text-amber-700 rounded-xl text-xs font-medium hover:bg-amber-100 transition-colors border border-amber-200"
          >
            <Headphones size={14} />
            Para ayuda aún más personalizada / Conectar con el Personal (Talk to staff)
          </button>
        </div>
      )}

      {/* NEW: Intervention Request Modal */}
      {showInterventionRequest && (
        <div className="absolute inset-0 z-[100] flex items-center justify-center p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-300">
          <div className="bg-white rounded-[40px] p-8 shadow-2xl border border-slate-100 max-w-xs w-full text-center animate-in zoom-in-95 duration-300">
            <div className="w-20 h-20 bg-amber-100 text-amber-600 rounded-full flex items-center justify-center mx-auto mb-6 ring-8 ring-amber-50">
              <Headphones size={40} />
            </div>
            <h3 className="text-xl font-black text-slate-900 mb-2 uppercase tracking-tight">
              {language === 'en' ? 'Request Staff' : 'Solicitar Asistencia'}
            </h3>
            <p className="text-slate-500 text-sm mb-6 leading-relaxed">
              {language === 'en' ? 'Our team will join this conversation shortly.' : 'Nuestro equipo se unirá a esta conversación en breve.'}
            </p>
            <div className="bg-slate-50 rounded-2xl p-4 mb-6 border border-slate-100">
              <textarea
                value={interventionReason}
                onChange={(e) => setInterventionReason(e.target.value)}
                placeholder={language === 'en' ? 'Briefly describe what you need...' : 'Describe brevemente lo que necesitas...'}
                className="w-full bg-transparent border-none outline-none text-sm text-slate-800 placeholder-slate-400 resize-none"
                rows={3}
              />
            </div>
            <div className="flex gap-3">
              <button 
                onClick={() => setShowInterventionRequest(false)}
                className="flex-1 py-3 bg-slate-100 text-slate-700 rounded-2xl font-bold text-xs uppercase tracking-widest hover:bg-slate-200 transition-all"
              >
                {language === 'en' ? 'Cancel' : 'Cancelar'}
              </button>
              <button 
                onClick={handleRequestIntervention}
                disabled={isRequestingIntervention || !interventionReason.trim()}
                className="flex-1 py-3 bg-amber-600 text-white rounded-2xl font-bold text-xs uppercase tracking-widest hover:bg-amber-700 transition-all disabled:opacity-50"
              >
                {isRequestingIntervention ? 'Sending...' : language === 'en' ? 'Request' : 'Solicitar'}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="p-4 bg-white border-t border-gray-100">
        <div className={`flex items-center gap-2 bg-gray-50 p-2 rounded-xl border transition-all ${
          error ? 'border-red-200' : 'border-gray-200 focus-within:border-brand-500 focus-within:ring-1 focus-within:ring-brand-500'
        }`}>
          <input
            type="text"
            value={inputText}
            onChange={(e) => { setInputText(e.target.value); if (e.target.value.trim().length >= 2) prewarmSession(); }}
            onKeyDown={(e) => e.key === 'Enter' && handleSendMessage(inputText)}
            placeholder={error ? (language === 'en' ? "Chat disabled" : "Chat deshabilitado") : t.chatPlaceholder}
            className="flex-1 bg-transparent border-none outline-none text-sm px-2 text-gray-800 placeholder-gray-400 disabled:text-gray-400"
            disabled={isLoading || !!error}
          />
          <button 
            onClick={() => handleSendMessage(inputText)}
            disabled={!inputText.trim() || isLoading || !!error}
            className={`p-2 rounded-lg transition-colors ${
              inputText.trim() && !isLoading && !error
                ? 'bg-brand-600 text-white hover:bg-brand-700 shadow-md' 
                : 'bg-gray-200 text-gray-400 cursor-not-allowed'
            }`}
          >
            <Send size={18} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default ChatTab;







