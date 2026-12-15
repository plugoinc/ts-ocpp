import CentralSystem from './cs';
import ChargePoint from './cp';
import { ChargePointAction } from './messages/cp';
import { Request } from './messages';
import { CentralSystemAction } from './messages/cs';
import { Right } from 'purify-ts';
import WebSocket from 'ws';
import { OCPP_1_6 } from './ws/constants';
import { MessageType } from './ws/types';

describe('test cs<->cp communication', () => {
  const connect = async (cp: ChargePoint, cs: CentralSystem) => {
    let triggerConnected = (_cpId: string) => { };
    cs.addConnectionListener((cpId, status) => {
      if (status === 'connected') triggerConnected(cpId);
    });
    const waitForConnection = (cpId: string) =>
      new Promise((resolve) => {
        triggerConnected = (connectedId) => {
          if (connectedId == cpId) resolve(cpId);
        };
      });

    const waitCentralSystem = waitForConnection(cp.id);
    await cp.connect();
    await waitCentralSystem;
  }


  it('should connect', async () => {
    const PORT = 8080;
    const cs = new CentralSystem(PORT, (_req, _cpId) => {
      throw new Error('cs');
    });

    const cp = new ChargePoint(
      '123',
      () => { throw new Error('123') },
      `ws://localhost:${PORT}`
    );
    await connect(cp, cs);

    cp.close();
    cs.close();
  });

  describe('sending messages', () => {
    const PORT = 8081;
    let waitCsReqTrigger = (_req: Request<ChargePointAction, 'v1.6-json'>) => { }
    const waitCsReq: Promise<Request<ChargePointAction, 'v1.6-json'>> = new Promise(resolve => waitCsReqTrigger = resolve);

    let waitCpReqTrigger = (_req: Request<CentralSystemAction, 'v1.6-json'>) => { }
    const _waitCpReq: Promise<Request<CentralSystemAction, 'v1.6-json'>> = new Promise(resolve => waitCpReqTrigger = resolve);

    const currentTime = new Date().toISOString();
    const cs = new CentralSystem(PORT, (req) => {
      waitCsReqTrigger(req as Request<ChargePointAction, 'v1.6-json'>);
      if (req.action === 'Heartbeat') {
        return { action: 'Heartbeat', ocppVersion: 'v1.6-json', currentTime };
      }
      if (req.action === 'StatusNotification') {
        return { action: 'StatusNotification', ocppVersion: 'v1.6-json' };
      }
      throw new Error('message not supported');
    }, { rejectInvalidRequests: false });

    const cp = new ChargePoint(
      '456',
      req => {
        waitCpReqTrigger(req as Request<CentralSystemAction, 'v1.6-json'>);
        if (req.action === 'GetConfiguration') return {
          action: 'GetConfiguration',
          ocppVersion: 'v1.6-json',
          configurationKey: [{
            key: 'Test',
            readonly: true,
          }]
        }
        throw new Error('456');
      },
      `ws://localhost:${PORT}`
    );

    beforeAll(async () => await connect(cp, cs));

    it('normal heartbeat', async () => {
      const csResp = await cp.sendRequest({ ocppVersion: 'v1.6-json', action: 'Heartbeat', payload: {} });

      expect((await waitCsReq).action).toBe('Heartbeat');
      expect(csResp.map(resp => resp.currentTime)).toStrictEqual(Right(currentTime));

      const cpResp = await cs.sendRequest({
        action: 'GetConfiguration',
        chargePointId: '456',
        ocppVersion: 'v1.6-json',
        payload: {},
      });
      expect(cpResp.map(resp => resp.configurationKey?.[0].key)).toStrictEqual(Right('Test'));
    })

    it('rejects invalid message', async () => {
      const csResp = await cp.sendRequest({
        ocppVersion: 'v1.6-json',
        action: 'StatusNotification',
        payload: { connectorId: 0, errorCode: 'NoError', status: 'INVALID' as any }
      });
      expect(csResp.isLeft()).toBeTruthy();
    });

    afterAll(() => cs.close());
  });

  describe('when two sockets of the same charge point are open', () => {
    const PORT = 8082;
    const CP_ID = 'dup';
    let deferredMessageId: string | undefined;
    let triggerDeferredRequest = () => { };
    let disconnections = 0;
    let triggerDisconnected = () => { };

    const cs = new CentralSystem(PORT, (req, _metadata, messageId) => {
      if (req.action === 'Heartbeat') {
        // answer later with sendResponseWithId
        deferredMessageId = messageId;
        triggerDeferredRequest();
        return false;
      }
      throw new Error('message not supported');
    });
    cs.addConnectionListener((cpId, status) => {
      if (cpId !== CP_ID || status !== 'disconnected') return;
      disconnections += 1;
      triggerDisconnected();
    });

    type RawSocket = { socket: WebSocket, received: any[] };
    let sockets: RawSocket[] = [];

    /** opens a websocket like a charge point does; it answers every CALL with an empty CALLRESULT */
    const openSocket = () => new Promise<RawSocket>((resolve, reject) => {
      const socket = new WebSocket(`ws://localhost:${PORT}/${CP_ID}`, OCPP_1_6);
      const raw: RawSocket = { socket, received: [] };
      socket.on('message', data => {
        const message = JSON.parse(data.toString());
        raw.received.push(message);
        if (message[0] === MessageType.CALL) socket.send(JSON.stringify([MessageType.CALLRESULT, message[1], { configurationKey: [] }]));
      });
      socket.on('open', () => { sockets.push(raw); resolve(raw); });
      socket.on('error', reject);
    });

    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 100 && !condition(); i++) await new Promise(r => setTimeout(r, 10));
      expect(condition()).toBe(true);
    };
    const openConnectionCount = () => ((cs as any).connections[CP_ID] ?? []).length;
    const closeSocket = async (raw: RawSocket, expectedOpenCount: number) => {
      raw.socket.close();
      await waitFor(() => openConnectionCount() === expectedOpenCount);
    };
    const getConfiguration = () => cs.sendRequest({
      action: 'GetConfiguration',
      ocppVersion: 'v1.6-json',
      chargePointId: CP_ID,
      payload: {},
    });
    const calls = (raw: RawSocket) => raw.received.filter(m => m[0] === MessageType.CALL);

    beforeEach(() => {
      deferredMessageId = undefined;
      disconnections = 0;
    });
    afterEach(async () => {
      sockets.forEach(raw => raw.socket.terminate());
      sockets = [];
      await waitFor(() => openConnectionCount() === 0);
    });
    afterAll(() => cs.close());

    it('sends requests to the newest socket', async () => {
      const first = await openSocket();
      const second = await openSocket();
      await waitFor(() => openConnectionCount() === 2);

      (await getConfiguration()).unsafeCoerce();

      expect(calls(second)).toHaveLength(1);
      expect(calls(first)).toHaveLength(0);
    });

    it('sends deferred responses to the newest socket', async () => {
      const first = await openSocket();
      const second = await openSocket();
      await waitFor(() => openConnectionCount() === 2);

      const requestReceived = new Promise<void>(resolve => triggerDeferredRequest = resolve);
      second.socket.send(JSON.stringify([MessageType.CALL, 'heartbeat-1', 'Heartbeat', {}]));
      await requestReceived;
      expect(deferredMessageId).toBe('heartbeat-1');

      const currentTime = new Date().toISOString();
      (await cs.sendResponseWithId({
        chargePointId: CP_ID,
        messageId: 'heartbeat-1',
        response: { action: 'Heartbeat', ocppVersion: 'v1.6-json', currentTime },
      })).unsafeCoerce();
      await waitFor(() => second.received.length === 1);

      expect(second.received).toStrictEqual([[MessageType.CALLRESULT, 'heartbeat-1', { currentTime }]]);
      expect(first.received).toHaveLength(0);
    });

    it('notifies disconnection only once, when the last socket closes', async () => {
      const first = await openSocket();
      const second = await openSocket();
      await waitFor(() => openConnectionCount() === 2);

      await closeSocket(first, 1);
      expect(disconnections).toBe(0);
      // the remaining socket is still used
      (await getConfiguration()).unsafeCoerce();
      expect(calls(second)).toHaveLength(1);

      const disconnected = new Promise<void>(resolve => triggerDisconnected = resolve);
      await closeSocket(second, 0);
      await disconnected;
      expect(disconnections).toBe(1);
      expect((await getConfiguration()).isLeft()).toBe(true);
    });

    it('sends requests to the older socket after the newest one closes', async () => {
      const first = await openSocket();
      const second = await openSocket();
      await waitFor(() => openConnectionCount() === 2);

      await closeSocket(second, 1);
      expect(disconnections).toBe(0);

      (await getConfiguration()).unsafeCoerce();
      expect(calls(first)).toHaveLength(1);
      expect(calls(second)).toHaveLength(0);
    });
  });
});
