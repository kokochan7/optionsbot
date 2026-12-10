import type {
  AccountSummary,
  BrokerMode,
  BrokerOrderResult,
  MarketClock,
  OptionContract,
  OrderLegInput,
  SpreadRecord,
  UnderlyingSnapshot,
} from "../types";

export interface BrokerAdapter {
  readonly mode: BrokerMode;
  getMarketClock(): Promise<MarketClock>;
  getAccount(openSpreads: SpreadRecord[]): Promise<AccountSummary>;
  getUnderlyingSnapshots(
    symbols: string[],
    minVrpEdge: number,
    minIvRank: number
  ): Promise<UnderlyingSnapshot[]>;
  getOptionChain(
    symbol: string,
    minDte: number,
    maxDte: number
  ): Promise<OptionContract[]>;
  markSpread(spread: SpreadRecord): Promise<{
    current_mark: number;
    dte: number;
    net_delta: number;
    net_gamma: number;
    net_theta: number;
    net_vega: number;
    stale?: boolean;
  }>;
  getOpenOptionSymbols?(): Promise<Set<string> | null>;
  placeSpreadOrder(params: {
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    limitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult>;
  getOrderStatus(
    brokerOrderId: string,
    currentLimitPrice: number,
    naturalPrice: number,
    side: "open" | "close"
  ): Promise<BrokerOrderResult>;
  replaceSpreadOrder(params: {
    brokerOrderId: string;
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    newLimitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult>;
  cancelOrder(brokerOrderId: string): Promise<void>;
  onSpreadClosed?(realizedPnlDollars: number): Promise<void>;
  advanceSimulation?(days?: number): Promise<void>;
  resetSimulation?(): Promise<void>;
}
