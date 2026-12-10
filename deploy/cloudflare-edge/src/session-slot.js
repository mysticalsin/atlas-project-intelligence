// The Durable Object's one live interview per signed-in person: the newest connect wins. Replacement is serialised, so two connects that
// overlap while the old session is being failed can never both install a session (the first would be orphaned, still live and sending audio).
export class SessionSlot {
  constructor() { this.session = null; this.latest = 0; this.tail = Promise.resolve(); }

  // make() builds the new session. Resolves to it, or to null when a newer connect arrived first: the caller then refuses its socket.
  // A session that is not alive (closing: no audio, no input; or closed) is left to finish and never failed again.
  install(make, message) {
    const mine = ++this.latest;
    const run = this.tail.then(async () => {
      if (mine !== this.latest) return null; // refused before it started: a newer connect is already waiting
      const old = this.session;
      if (old?.alive) { try { await old.fail(message, 'voice-contract', 'newest_window'); } catch { /* the old one is going away either way */ } }
      if (mine !== this.latest) return null; // refused while the old one was closing
      return this.session = make();
    });
    this.tail = run.catch(() => {});
    return run;
  }
}
