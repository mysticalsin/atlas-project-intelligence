// The Durable Object's one live interview per signed-in person: the newest connect wins. Replacement is serialised, so two connects that
// overlap while the old session is being failed can never both install a session (the first would be orphaned, still live and sending audio).
export class SessionSlot {
  constructor() { this.session = null; this.latest = 0; this.tail = Promise.resolve(); }

  // make() builds the new session. Resolves to it, or to null when a newer connect arrived first: the caller then refuses its socket.
  // A session that is not alive (closing: no audio, no input; or closed) is left to finish and never failed again.
  // admit(), when given, is asked in turn, before the old session is failed: false refuses this connect too. The Interview object asks the
  // voice gate whether this connect's lease token is still the person's current one: the gate's newest window and this object's
  // newest connect can differ when the connects overtake each other (swarm seed lease-order-race).
  install(make, message, admit = null) {
    const mine = ++this.latest;
    const run = this.tail.then(async () => {
      if (mine !== this.latest) return null; // refused before it started: a newer connect is already waiting
      if (admit && !(await admit())) return null; // superseded at the gate: a newer window holds the person's lease
      if (mine !== this.latest) return null; // a newer connect arrived while the gate answered
      const old = this.session;
      if (old?.alive) { try { await old.fail(message, 'voice-contract', 'newest_window'); } catch { /* the old one is going away either way */ } }
      if (mine !== this.latest) return null; // refused while the old one was closing
      return this.session = make();
    });
    this.tail = run.catch(() => {});
    return run;
  }
}
