/**
 * Read-only Typert remote service for the dispatch board (host side).
 *
 * Mirrors the shape used by the official plugin remotes: a Cordis service
 * registered under a unique key, with the method list written on the
 * prototype under the stable protocol marker. The web client mounts a matching
 * descriptor (`client.js`) and calls `remote.mainCoordinator.board()` over the
 * official `/api` channel; no extra entitlement or transport is involved.
 *
 * The board is only the coordinator's dispatch ledger — workers never see this
 * service and the client only renders it inside the coordinator session.
 */
export const BOARD_REMOTE_SERVICE_KEY = 'dsh-main-coordinatorBoard'
export const BOARD_REMOTE_NAMESPACE = 'mainCoordinator'
export const BOARD_REMOTE_METHODS = Object.freeze(['board'])

/** Stable marker string read by the host's SRC channel (not a package import). */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * @param {{ board: ReturnType<import('./board.js').createBoard>, getCoordinatorId: () => string | undefined, ctx: any }} options
 */
export function createBoardRemote({ board, getCoordinatorId, ctx }) {
  if (board === undefined || typeof board.list !== 'function') {
    throw new Error('dsh-main-coordinator: createBoardRemote 需要 board')
  }

  class CoordinatorBoardRemote {
    constructor() {
      /** @type {any} */
      this.ledger = board
      this.typertRemote = {
        service: this,
        serviceKey: BOARD_REMOTE_SERVICE_KEY,
        namespace: BOARD_REMOTE_NAMESPACE,
      }
    }

    /**
     * Snapshot of the dispatch board. The client filters by coordinatorId so a
     * worker (or any other) session never shows the coordinator's board.
     * @returns {Promise<{ coordinatorId: string | null, tasks: Array<any>, now: number }>}
     */
    async board() {
      const coordinatorId = getCoordinatorId()
      return {
        coordinatorId: typeof coordinatorId === 'string' && coordinatorId !== '' ? coordinatorId : null,
        tasks: this.ledger.list(),
        now: Date.now(),
      }
    }
  }

  Object.defineProperty(CoordinatorBoardRemote.prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze(BOARD_REMOTE_METHODS.map((method) => Object.freeze({
        method,
        invocation: Object.freeze({ kind: 'direct' }),
      }))),
    }),
  })

  const remote = new CoordinatorBoardRemote()
  ctx.provide(BOARD_REMOTE_SERVICE_KEY, remote)
  return remote
}
