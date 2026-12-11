/** Minimal client for the Canton JSON Ledger API v2 (Canton 3.x). */

export type TokenProvider = () => Promise<string | undefined>;

export interface LedgerClientConfig {
  baseUrl: string; // e.g. http://canton-participant.internal:7575
  userId: string; // Ledger API user the relayer acts as
  token?: TokenProvider; // bearer JWT; omitted for an unauthenticated LocalNet
  synchronizerId?: string;
  fetchImpl?: typeof fetch;
}

export interface ExerciseCommand {
  ExerciseCommand: {
    templateId: string;
    contractId: string;
    choice: string;
    choiceArgument: Record<string, unknown>;
  };
}

export interface CreateCommand {
  CreateCommand: { templateId: string; createArguments: Record<string, unknown> };
}

export interface CreateAndExerciseCommand {
  CreateAndExerciseCommand: { templateId: string; createArguments: Record<string, unknown>; choice: string; choiceArgument: Record<string, unknown> };
}

export type LedgerCommand = ExerciseCommand | CreateCommand | CreateAndExerciseCommand;

/** A contract the submitter cannot see, attached to the command (explicit disclosure). */
export interface DisclosedContract {
  templateId: string;
  contractId: string;
  createdEventBlob: string;
  synchronizerId: string;
}

export interface InterfaceView {
  interfaceId: string;
  viewValue?: any;
}

export interface CreatedEvent {
  contractId: string;
  templateId: string;
  createArgument: any;
  signatories: string[];
  observers?: string[];
  createdEventBlob?: string;
  interfaceViews?: InterfaceView[];
  /** Set by activeContracts: where the contract is assigned (needed to disclose it). */
  synchronizerId?: string;
}

export interface ContractQuery {
  /** Template id, or interface id when `byInterface` is set (package-name form `#pkg:Module:Entity`). */
  id: string;
  byInterface?: boolean;
  withBlob?: boolean;
}

export interface LedgerTransaction {
  updateId: string;
  commandId?: string;
  offset: number;
  events: Array<{ CreatedEvent?: CreatedEvent; ArchivedEvent?: { contractId: string; templateId: string }; ExercisedEvent?: any }>;
}

export class LedgerApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
    this.name = "LedgerApiError";
  }

  /** The ledger rejected the command id as a duplicate (already submitted). */
  get isDuplicate(): boolean {
    const text = JSON.stringify(this.body ?? "");
    return this.status === 409 || /DUPLICATE_COMMAND|ALREADY_EXISTS/.test(text);
  }
}

export class LedgerClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: LedgerClientConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async submitAndWait(params: {
    commandId: string;
    actAs: string[];
    readAs?: string[];
    commands: LedgerCommand[];
    disclosedContracts?: DisclosedContract[];
  }): Promise<LedgerTransaction> {
    const body = {
      commands: {
        commands: params.commands,
        commandId: params.commandId,
        userId: this.config.userId,
        actAs: params.actAs,
        readAs: params.readAs ?? [],
        disclosedContracts: params.disclosedContracts ?? [],
        ...(this.config.synchronizerId ? { synchronizerId: this.config.synchronizerId } : {}),
      },
    };
    const res = await this.request("POST", "/v2/commands/submit-and-wait-for-transaction", body);
    return res.transaction as LedgerTransaction;
  }

  async ledgerEnd(): Promise<number> {
    const res = await this.request("GET", "/v2/state/ledger-end");
    return Number(res.offset);
  }

  /** Active contracts of one template (or interface) visible to `party`, at the current ledger end. */
  async activeContracts(party: string, query: string | ContractQuery): Promise<CreatedEvent[]> {
    const q: ContractQuery = typeof query === "string" ? { id: query } : query;
    const offset = await this.ledgerEnd();
    if (offset === 0) return [];
    const identifierFilter = q.byInterface
      ? { InterfaceFilter: { value: { interfaceId: q.id, includeInterfaceView: true, includeCreatedEventBlob: !!q.withBlob } } }
      : { TemplateFilter: { value: { templateId: q.id, includeCreatedEventBlob: !!q.withBlob } } };
    const body = {
      eventFormat: { filtersByParty: { [party]: { cumulative: [{ identifierFilter }] } }, verbose: false },
      activeAtOffset: offset,
    };
    const rows = (await this.request("POST", "/v2/state/active-contracts", body)) as any[];
    const out: CreatedEvent[] = [];
    for (const row of rows ?? []) {
      const active = row?.contractEntry?.JsActiveContract;
      if (active?.createdEvent) out.push({ ...active.createdEvent, synchronizerId: active.synchronizerId } as CreatedEvent);
    }
    return out;
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = this.config.token ? await this.config.token() : undefined;
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await this.fetchImpl(this.config.baseUrl.replace(/\/$/, "") + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      /* keep raw text */
    }
    if (!res.ok) {
      throw new LedgerApiError(`Ledger API ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`, res.status, parsed);
    }
    return parsed;
  }
}
