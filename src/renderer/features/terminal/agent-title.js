import { AgentOscParser } from '../../../shared/agent-osc.js'

// Passive OSC 0/2 title recognizer backed by the shared bounded frame parser.
// No terminal screen, output text or input retained.
export class AgentTitleParser {
  constructor(onTitle, limit = 1024) {
    this.onTitle = onTitle
    this.limit = limit
    this.parser = new AgentOscParser({
      titleLimit: limit,
      onOsc: frame => {
        if (frame.type === 'title') this.onTitle(frame.body)
      }
    })
  }

  get body() {
    return this.parser.titleBody
  }

  reset() {
    this.parser.reset()
  }

  feed(data) {
    this.parser.feed(data)
  }
}
