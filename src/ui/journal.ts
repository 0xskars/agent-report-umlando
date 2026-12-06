// The worklog tab: calendar, day clock, week and projects. Its file stays empty; entries live in plugin storage.
import { startApp } from './app'

startApp('journal')
// Orca marks an editor loaded once it reads its document; the content is unused.
void orca.document?.get().catch(() => undefined)
