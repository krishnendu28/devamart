import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import Icon from './Icons';

const INTRO_KEY = 'dm_devam_intro_seen_v1';

export default function ChatBot() {
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [input, setInput] = useState('');
  const [typing, setTyping] = useState(false);
  const [intro, setIntro] = useState(false);
  const { user } = useAuth();
  const bodyRef = useRef(null);
  const timerRef = useRef(null);

  const reducedMotion = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (open && messages.length === 0) {
      api('/api/chat/welcome', { auth: false }).then(w => {
        setMessages([{ sender: 'bot', text: w.answer }]);
        setSuggestions(w.suggestions || []);
      }).catch(() => {
        setMessages([{ sender: 'bot', text: 'Namaste, I am Devam. Ask me about products, delivery, payment or returns.' }]);
      });
    }
  }, [open, messages.length]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [messages, typing, intro]);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  function markIntroSeen() {
    try { sessionStorage.setItem(INTRO_KEY, '1'); } catch {}
  }

  function openChat() {
    let seen = false;
    try { seen = sessionStorage.getItem(INTRO_KEY) === '1'; } catch {}
    setOpen(true);
    if (!seen && !reducedMotion) {
      setIntro(true);
      markIntroSeen();
      timerRef.current = setTimeout(() => setIntro(false), 2500);
    } else {
      setIntro(false);
      if (!seen) markIntroSeen();
    }
  }

  function skipIntro() {
    if (timerRef.current) clearTimeout(timerRef.current);
    setIntro(false);
    markIntroSeen();
  }

  async function send(text) {
    const msg = (text ?? input).trim();
    if (!msg) return;
    setMessages(m => [...m, { sender: 'user', text: msg }]);
    setInput('');
    setTyping(true);
    try {
      const d = await api('/api/chat', { method: 'POST', body: { message: msg, userId: user?.id }, auth: false });
      setTimeout(() => {
        setMessages(m => [...m, { sender: 'bot', text: d.reply }]);
        setSuggestions(d.suggestions || []);
        setTyping(false);
      }, reducedMotion ? 0 : 250);
    } catch (e) {
      setTyping(false);
      setMessages(m => [...m, { sender: 'bot', text: 'Sorry, I could not reach the server. Please try again.' }]);
    }
  }

  if (!open) {
    return <button className="chat-fab" aria-label="Chat with Devam" onClick={openChat}><Icon name="chat" size={28} /></button>;
  }

  return (
    <div className="chat-panel" role="dialog" aria-label="Devam assistant">
      <div className="chat-head">
        <span className="ava" aria-hidden="true">?</span>
        <span>
          <b>Devam ? Assistant</b>
          <small>{intro ? 'Rising to help you...' : 'Online ? replies instantly'}</small>
        </span>
        <button className="icon-btn" style={{ marginLeft: 'auto', background: 'rgba(255,255,255,.15)', borderColor: 'rgba(255,255,255,.3)', color: '#fff' }} onClick={() => setOpen(false)} aria-label="Close chat">?</button>
      </div>
      <div className="chat-body" ref={bodyRef}>
        {intro && (
          <div className="devam-intro" aria-live="polite">
            <div className="devam-smoke" aria-hidden="true" />
            <div className="devam-genie" aria-hidden="true">
              <div className="devam-aura" />
              <div className="devam-face">??</div>
              <div className="devam-hands">??</div>
            </div>
            <p className="devam-intro-text"><b>Namaste.</b> I am Devam, your DevaMart guide.</p>
            <button type="button" className="devam-skip" onClick={skipIntro}>Skip intro</button>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`msg ${m.sender}`}>{m.text}</div>
        ))}
        {typing && <div className="msg bot">Devam is typing...</div>}
      </div>
      {suggestions.length > 0 && !intro && (
        <div className="suggestions">
          {suggestions.map((s, i) => (
            <button key={i} onClick={() => send(s)}>{s}</button>
          ))}
        </div>
      )}
      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <input placeholder="Ask about kits, delivery, payments..." value={input} onChange={e => setInput(e.target.value)} aria-label="Message Devam" />
        <button type="submit" aria-label="Send"><Icon name="send" size={18} /></button>
      </form>
    </div>
  );
}
