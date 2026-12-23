# Code Review

Three independent reviewers read the finished code: two Claude agents (backend; API, UI and requirements) and Codex. They did not see the earlier discussion. None found a security problem or a loss of saved data. Every accepted finding was traced in the code, and the ones marked with a test were first reproduced by a failing test.

| Finding | Decision |
| --- | --- |
| A lost PostgreSQL connection during a transaction stopped the whole process | Fixed, with a test |
| Text with half of an emoji froze its competitor forever | Fixed, with a test. An answer that cannot be stored is now a visible failed poll |
| A NUL character in an LLM text undid the whole group | Fixed, with a test |
| Jobs held up by a slow database reached the source as a burst | Fixed, with a test |
| Queries had no time limit | Fixed: 15 seconds |
| Many new competitors displaced scheduled polls | Fixed, with a test |
| Several `429` answers at once could shorten a pause or undo a lower rate | Fixed within one worker, with a test. Workers in several processes could still do this for a moment |
| A stored rate could be higher than a new setting | Fixed, with a test |
| Prices such as `USDT 29/mo` or `₹ 29/mo` looked different in every format | Fixed, with a test |
| Stopping hung while Redis was away | Fixed: at most 50 seconds |
| A fast source could not be used fully | Fixed: the batch size follows the rate |
| Possible deadlock between removing a competitor and saving summaries | Fixed: rows are locked in one order |
| Own instances on ports 4002 and 4001 collided with the bundled ones | Fixed: the ports can be changed |
| The UI never updated when answers took longer than 5 seconds | Fixed |
| Adding and "Check now" gave no visible answer | Fixed |
| Invalid characters in ids gave a server error, and an empty JSON `DELETE` was rejected | Fixed, with tests |
| The load test could use a paid model from `.env` | Fixed |
| The simulator could reset the real count of LLM calls | Fixed: simulated calls are counted separately |
| Some tests promised more than they proved | Fixed: renamed or extended |
| Second look by Codex at the fixes: four new problems, such as polling that stopped when every database answer was slow | Fixed, the main one with a test |
| An LLM call started before midnight UTC can be sent after it | Not changed, decided by the author: a call counts for the day it was started. Only one call runs at a time |
