import WebSocket from 'ws';
import Connection from './connection';
import { chargePointActions, ChargePointAction } from '../messages/cp';
import { centralSystemActions } from '../messages/cs';
import { OCPPRequestTimedOutError } from '../errors';
import { Request } from '../messages';

type SentMessage = [number, string, ...unknown[]];

const createConnection = (requestTimeout?: number) => {
  const sent: SentMessage[] = [];
  let sendError: Error | undefined;
  const socket = {
    send: (data: string, cb: (err?: Error) => void) => {
      sent.push(JSON.parse(data));
      cb(sendError);
    },
    close: () => { },
  } as unknown as WebSocket;
  const connection = new Connection<ChargePointAction>(
    socket,
    () => { throw new Error('not used'); },
    chargePointActions,
    centralSystemActions,
    true,
    undefined,
    requestTimeout,
  );
  return {
    connection,
    sent,
    failNextSend: (error: Error) => { sendError = error; },
    respond: (id: string, payload: object) => connection.handleWebsocketData(JSON.stringify([3, id, payload])),
    respondError: (id: string) => connection.handleWebsocketData(JSON.stringify([4, id, 'InternalError', 'boom', {}])),
  };
};

const remoteStart: Request<'RemoteStartTransaction', 'v1.6-json'> = {
  action: 'RemoteStartTransaction',
  ocppVersion: 'v1.6-json',
  idTag: 'TAG',
};

// lets the connection finish sending before we respond
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('Connection.sendRequest', () => {
  it('generates a UUID as message id when none is given', async () => {
    const { connection, sent, respond } = createConnection();
    const result = connection.sendRequest('RemoteStartTransaction', remoteStart).run();
    await flush();

    const [type, id, action] = sent[0];
    expect(type).toBe(2);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(action).toBe('RemoteStartTransaction');

    respond(id, { status: 'Accepted' });
    expect((await result).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });
  });

  it('uses the given message id', async () => {
    const { connection, sent, respond } = createConnection();
    const result = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'msg-1' }).run();
    await flush();

    expect(sent[0][1]).toBe('msg-1');
    respond('msg-1', { status: 'Accepted' });
    expect((await result).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });
  });

  it('times out with the per-request timeout instead of the connection timeout', async () => {
    const { connection } = createConnection(60_000);
    const startedAt = Date.now();
    const result = await connection.sendRequest('RemoteStartTransaction', remoteStart, { requestTimeout: 50 }).run();

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result.extract()).toBeInstanceOf(OCPPRequestTimedOutError);
  });

  it('times out with the connection timeout when no per-request timeout is given', async () => {
    const { connection } = createConnection(50);
    const result = await connection.sendRequest('RemoteStartTransaction', remoteStart).run();

    expect(result.extract()).toBeInstanceOf(OCPPRequestTimedOutError);
  });

  it('ignores a response that arrives after the timeout', async () => {
    const { connection, respond } = createConnection();
    const result = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'late', requestTimeout: 20 }).run();
    expect(result.extract()).toBeInstanceOf(OCPPRequestTimedOutError);

    // must not throw even though nobody waits for this id anymore
    expect(() => respond('late', { status: 'Accepted' })).not.toThrow();
    await flush();
  });

  it('can resend with the same id after a timeout and receives the late response of the first send', async () => {
    const { connection, sent, respond } = createConnection();
    const first = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'retry', requestTimeout: 20 }).run();
    expect(first.extract()).toBeInstanceOf(OCPPRequestTimedOutError);

    const second = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'retry', requestTimeout: 1_000 }).run();
    await flush();
    expect(sent.map(m => m[1])).toStrictEqual(['retry', 'retry']);

    // response to the first send arrives during the second wait
    respond('retry', { status: 'Accepted' });
    // response to the second send arrives after that and is ignored
    respond('retry', { status: 'Rejected' });

    expect((await second).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });
  });

  it('rejects a message id that is still waiting for a response', async () => {
    const { connection, sent, respond } = createConnection();
    const first = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'dup' }).run();
    await flush();

    const second = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'dup' }).run();
    expect(second.isLeft()).toBe(true);
    expect(sent).toHaveLength(1);

    // the first request still receives its response
    respond('dup', { status: 'Accepted' });
    expect((await first).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });
  });

  it.each([
    ['empty', ''],
    ['longer than 36 characters', 'x'.repeat(37)],
  ])('rejects a message id that is %s', async (_label, messageId) => {
    const { connection, sent } = createConnection();
    const result = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId }).run();

    expect(result.isLeft()).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('returns an error for CALLERROR and removes the id', async () => {
    const { connection, respondError } = createConnection();
    const result = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'err' }).run();
    await flush();
    respondError('err');

    const error = (await result).extract();
    expect(error).not.toBeInstanceOf(OCPPRequestTimedOutError);
    expect(error).toMatchObject({ errorCode: 'InternalError' });

    // the id can be used again right away
    const again = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'err', requestTimeout: 20 }).run();
    expect((await again).extract()).toBeInstanceOf(OCPPRequestTimedOutError);
  });

  it('removes the id when sending fails, so the same id can be sent again', async () => {
    const { connection, failNextSend, sent, respond } = createConnection();
    failNextSend(new Error('socket closed'));
    const failed = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'send-fail' }).run();
    expect(failed.isLeft()).toBe(true);
    expect(failed.extract()).not.toBeInstanceOf(OCPPRequestTimedOutError);

    failNextSend(undefined as unknown as Error);
    const retried = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'send-fail' }).run();
    await flush();
    expect(sent).toHaveLength(2);
    respond('send-fail', { status: 'Accepted' });
    expect((await retried).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });
  });

  it.each([0, -1, NaN])('rejects a request timeout of %p', async (requestTimeout) => {
    const { connection, sent } = createConnection();
    const result = await connection.sendRequest('RemoteStartTransaction', remoteStart, { requestTimeout }).run();

    expect(result.isLeft()).toBe(true);
    expect(result.extract()).not.toBeInstanceOf(OCPPRequestTimedOutError);
    expect(sent).toHaveLength(0);
  });

  it('accepts ids that are names of Object.prototype properties', async () => {
    const { connection, respond } = createConnection();
    const result = connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'constructor' }).run();
    await flush();
    respond('constructor', { status: 'Accepted' });
    expect((await result).unsafeCoerce()).toStrictEqual({ status: 'Accepted' });

    // a response with such an id that is not waited for is ignored
    expect(() => respond('toString', { status: 'Accepted' })).not.toThrow();
    await flush();
  });

  it('returns a timeout error without an unhandled rejection when the send takes longer than the timeout', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const socket = {
        // calls back after the timeout has fired
        send: (_data: string, cb: (err?: Error) => void) => setTimeout(() => cb(), 60),
      } as unknown as WebSocket;
      const connection = new Connection<ChargePointAction>(
        socket, () => { throw new Error('not used'); }, chargePointActions, centralSystemActions,
      );
      const result = await connection.sendRequest('RemoteStartTransaction', remoteStart, { requestTimeout: 10 }).run();
      await flush();

      expect(result.extract()).toBeInstanceOf(OCPPRequestTimedOutError);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('does not register a response handler for an invalid request', async () => {
    const { connection, sent } = createConnection(20);
    const invalid = await connection.sendRequest(
      'RemoteStartTransaction',
      { ...remoteStart, idTag: 123 as unknown as string },
      { messageId: 'invalid' },
    ).run();
    expect(invalid.isLeft()).toBe(true);
    expect(sent).toHaveLength(0);

    // the same id is free to use
    const valid = await connection.sendRequest('RemoteStartTransaction', remoteStart, { messageId: 'invalid' }).run();
    expect(valid.extract()).toBeInstanceOf(OCPPRequestTimedOutError);
  });
});
