import WebSocket from 'ws';
import { parseOCPPMessage, stringifyOCPPMessage } from './format';
import { MessageType, OCPPJMessage } from './types';
import { ActionName, Request, RequestHandler, Response } from '../messages';
import { OCPPApplicationError, OCPPRequestError, OCPPRequestTimedOutError, ValidationError } from '../errors/index';
import { validateMessageRequest, validateMessageResponse } from '../messages/validation';
import * as uuid from 'uuid';
import { EitherAsync, Left, Right, Just, Nothing, MaybeAsync, Either } from 'purify-ts';
import Debug from "debug";
const debug = Debug("ts-ocpp:ws");

/** OCPP-J 1.6 §4.1.4: the message id is at most 36 characters */
const MAX_MESSAGE_ID_LENGTH = 36;
const isValidMessageId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= MAX_MESSAGE_ID_LENGTH;

export type SendRequestOptions = {
  /** OCPP message id. When omitted, a new UUID is generated */
  messageId?: string,
  /** how long to wait for the response of this call, in milliseconds */
  requestTimeout?: number,
};


export default class Connection<ReqAction extends ActionName<'v1.6-json'>> {
  /** response handlers of the requests that are waiting for a response, by message id */
  private messageTriggers = new Map<string, (m: OCPPJMessage) => void>();
  constructor(
    public readonly socket: WebSocket,
    private readonly requestHandler: RequestHandler<ReqAction, ValidationError | undefined, 'v1.6-json'>,
    private readonly requestedActions: ReqAction[],
    private readonly respondedActions: ActionName<'v1.6-json'>[],
    private readonly rejectInvalidRequests: boolean = true,
    private readonly handlers?: {
      onReceiveRequest: (m: OCPPJMessage) => void,
      onSendResponse: (m: OCPPJMessage) => void,
      onSendRequest: (m: OCPPJMessage) => void,
      onReceiveResponse: (m: OCPPJMessage) => void,
    },
    private readonly requestTimeout?: number,
  ) { }

  /**
   * Sends a CALL and waits for its CALLRESULT / CALLERROR.
   *
   * - `options.messageId`: OCPP message id to use. When omitted, a new UUID is generated.
   *   The same id may be reused to resend a request after it timed out
   *   (OCPP-J 1.6 errata, section 3.1). An id that is still waiting for a response is rejected.
   * - `options.requestTimeout`: how long to wait for the response of this call, in milliseconds.
   *   When omitted, the connection-wide `requestTimeout` (default 30 seconds) is used.
   *
   * On timeout, the request fails with `OCPPRequestTimedOutError` and the id is no longer waited for,
   * so a response that arrives later is ignored unless the same id is sent again.
   */
  public sendRequest<T extends ActionName<'v1.6-json'>>(
    action: T,
    { action: _, ocppVersion: __, ...payload }: Request<T, 'v1.6-json'>,
    options: SendRequestOptions = {},
  ): EitherAsync<OCPPRequestError, Response<T, 'v1.6-json'>> {
    return EitherAsync.fromPromise(async () => {
      const id = options.messageId ?? uuid.v4();
      const timeout = options.requestTimeout ?? this.requestTimeout ?? 30_000;
      if (!isValidMessageId(id)) {
        return Left(new OCPPApplicationError(`message id must be a non-empty string of at most ${MAX_MESSAGE_ID_LENGTH} characters`));
      }
      if (!Number.isFinite(timeout) || timeout <= 0) {
        return Left(new OCPPApplicationError(`request timeout must be a positive number of milliseconds: ${timeout}`));
      }
      debug(`preparing to send request ${action} with id ${id}`);
      if (this.messageTriggers.has(id)) {
        return Left(new OCPPApplicationError(`a request with id ${id} is still waiting for a response`));
      }
      const validateResult = validateMessageRequest(action, payload, this.respondedActions);
      if (validateResult.isLeft()) {
        debug(`request ${action} with id ${id} is invalid: ${validateResult.extract().toString()}`);
        return Left(new OCPPApplicationError(validateResult.extract().toString()))
      }

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      let trigger: ((m: OCPPJMessage) => void) | undefined;
      const waitResponse: Promise<OCPPJMessage> = new Promise((resolve, reject) => {
        trigger = resolve;
        timeoutId = setTimeout(() => {
          debug(`request ${action} with id ${id} timed out after ${timeout}ms`);
          reject(new OCPPRequestTimedOutError(action));
        }, timeout);
      });
      // the timeout can fire while the send is still in progress, before anyone awaits waitResponse.
      // this keeps that rejection from becoming an unhandled rejection; it is still raised by `await waitResponse`
      waitResponse.catch(() => { });
      this.messageTriggers.set(id, trigger!);
      // remove the id when the call ends (response, timeout or send failure),
      // so a late response is ignored and the same id can be sent again
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        if (this.messageTriggers.get(id) === trigger) this.messageTriggers.delete(id);
      };

      const requestMessage = {
        id,
        type: MessageType.CALL,
        action,
        payload,
      } as const;
      let responseMessage: OCPPJMessage;
      try {
        debug(`sending request %o`, requestMessage);
        this.handlers?.onSendRequest(requestMessage);
        await this.sendOCPPMessage(requestMessage);
        responseMessage = await waitResponse;
      } finally {
        cleanup();
      }
      debug(`received response %o`, responseMessage);

      this.handlers?.onReceiveResponse(responseMessage);
      if (responseMessage.type === MessageType.CALL) return Left(
        new OCPPRequestError('response received was of CALL type, should be either CALLRESULT or CALLERROR')
      );
      if (responseMessage.type === MessageType.CALLERROR) return Left(
        new OCPPRequestError('other side responded with error', responseMessage.errorCode, responseMessage.errorDescription, responseMessage.errorDetails)
      );

      return Right(responseMessage.payload as Response<T, 'v1.6-json'>);
    })
  }

  public handleWebsocketData(data: WebSocket.Data) {
    parseOCPPMessage(data)
      .map(msg => this.handleOCPPMessage(msg))
      .map(async result => {
        await result.map(response => this.sendOCPPMessage(response))
      })
  }

  public close() {
    this.socket.close();
  }

  public async sendResponseWithId(id: string, response: Response<ReqAction, 'v1.6-json'>): Promise<void> {
    const { action: _action, ocppVersion: _ocppVersion, ...payload } = response as Response<ReqAction, 'v1.6-json'> & { ocppVersion?: string };
    const validateResult = validateMessageResponse(_action, payload, this.requestedActions);
    if (validateResult.isLeft()) {
      const message = validateResult.extract().toString();
      debug(`response ${_action} with id ${id} is invalid: ${message}`);
      throw new OCPPApplicationError(message);
    }

    const message: OCPPJMessage = {
      id,
      type: MessageType.CALLRESULT,
      payload,
    };
    this.handlers?.onSendResponse(message);
    await this.sendOCPPMessage(message);
  }

  private async sendOCPPMessage(message: OCPPJMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(stringifyOCPPMessage(message), err => {
        err ? reject(err) : resolve()
      })
    })
  }

  private handleOCPPMessage(message: OCPPJMessage): MaybeAsync<OCPPJMessage> {
    return MaybeAsync.fromPromise(async () => {
      debug(`received message %o`, message);
      switch (message.type) {
        case MessageType.CALL:
          this.handlers?.onReceiveRequest(message);
          const response =
            await EitherAsync.liftEither(validateMessageRequest(message.action, message.payload ?? {}, this.requestedActions))
              .map<{
                request: Request<ReqAction, 'v1.6-json'>,
                validationError?: ValidationError
              }>(request => ({ request }))
              .chainLeft(async validationError => {
                return (this.rejectInvalidRequests
                  ? Left(validationError)
                  // allow invalid requests to be passed to the handler
                  : Right({
                    validationError,
                    request: { action: message.action, ocppVersion: 'v1.6-json', ...message.payload } as Request<ReqAction, 'v1.6-json'>
                  }))
              })
              .chain(async ({ request, validationError }) => {
                try {
                  const response = await this.requestHandler(request, validationError, message.id);
                  return Right(response);
                } catch (error: any) {
                  return Left(new OCPPApplicationError('on handling chargepoint request').wrap(error));
                }
              });

          if (response.isRight() && response.extract() === false) {
            debug(`request handler for ${message.action} returned false, skipping automatic response for id ${message.id}`);
            return Nothing;
          }

          const formattedResponse =
          // falseは上記で早期リターンしているため、EitherのRightから除外する
            (response as Either<ValidationError | OCPPApplicationError, Response<ReqAction, "v1.6-json">>)
              // merge both failure and success to a OCPP-J message
              .either<OCPPJMessage>(fail => ({
                id: message.id,
                type: MessageType.CALLERROR,
                errorCode: 'GenericError',
                errorDescription: `[${fail.name}] ${fail.message}`,
                errorDetails: fail,
              }),
                // remove action and ocpp version from payload
                ({ action: _action, ocppVersion: _ocppVersion, ...payload }) => ({
                  type: MessageType.CALLRESULT,
                  id: message.id,
                  payload,
                }));
          this.handlers?.onSendResponse(formattedResponse);
          return Just(formattedResponse);
        case MessageType.CALLERROR:
        case MessageType.CALLRESULT: {
          const trigger = this.messageTriggers.get(message.id);
          if (!trigger) {
            debug(`received response with id ${message.id} that is not waited for, ignoring it`);
            break;
          }
          trigger(message);
        }
      }
      return Nothing;
    })
  }
}
