"""Request, response and result validation for contract v1."""

from datetime import datetime, timedelta
from math import fsum, isfinite
from typing import Annotated, Literal

from pydantic import (
    AfterValidator,
    AwareDatetime,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    model_validator,
)


def timestamp_string(value: object) -> str:
    if not isinstance(value, str) or ("T" not in value and " " not in value):
        raise ValueError("Use an ISO 8601 UTC timestamp")
    return value


def utc(value: datetime) -> datetime:
    if value.utcoffset() != timedelta(0):
        raise ValueError("Use an explicit UTC timestamp")
    return value


def utf8(value: str) -> str:
    value.encode("utf-8")
    return value


Timestamp = Annotated[
    AwareDatetime, BeforeValidator(timestamp_string), AfterValidator(utc)
]
Text = Annotated[str, Field(strict=True, min_length=1, pattern=r"\S")]
FreeText = Annotated[str, AfterValidator(utf8)]
ID = Annotated[int, Field(strict=True, gt=0, le=2**63 - 1)]
Count = Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
Number = Annotated[float, Field(strict=True, allow_inf_nan=False)]
Nonnegative = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0)]
Kind = Literal["idea", "member"]
Status = Literal["draft", "approved", "checked"]


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid")


class StudyInput(Payload):
    title: Text


class Study(StudyInput):
    id: int


class Studies(BaseModel):
    studies: list[Study]


class LinkInput(Payload):
    from_id: ID
    kind: Kind


class Link(LinkInput):
    to_id: ID


class LinkResponse(BaseModel):
    link: Link


class NodeInput(Payload):
    title: Text
    rule: Text
    links: list[LinkInput] = Field(default_factory=list)


class NodeSummary(BaseModel):
    id: int
    title: str
    rule: str
    status: Status
    inclusions: int
    mean_return_pct: float | None
    net_profit: float | None
    trade_count: int | None
    win_rate_pct: float | None


class NodeResponse(BaseModel):
    node: NodeSummary


class NodeCreation(NodeResponse):
    created: bool


class SearchResult(BaseModel):
    nodes: list[NodeSummary]


class Graph(SearchResult):
    study: Study
    links: list[Link]


class Check(Payload):
    label: Text
    net_profit: Number
    turnover: Nonnegative | None = Field(
        description="Null if turnover is unavailable. Zero and null have no return rate."
    )
    trade_count: Count
    winning_trades: Count
    fees: Nonnegative

    @model_validator(mode="after")
    def validate_wins(self):
        if self.winning_trades > self.trade_count:
            raise ValueError("Winning trades cannot exceed trade count")
        return self


class Conditions(Payload):
    start_utc: Timestamp
    end_utc: Timestamp
    execution: Text
    costs: Text
    notes: FreeText | None = None

    @model_validator(mode="after")
    def validate_window(self):
        if self.start_utc >= self.end_utc:
            raise ValueError("The end must be after the start")
        return self


class Trade(Payload):
    label: Text
    net_profit: Number
    fees: Nonnegative
    turnover: Nonnegative
    entry_utc: Timestamp | None = None
    exit_utc: Timestamp | None = None
    instrument: Text | None = None

    @model_validator(mode="after")
    def validate_order(self):
        if self.entry_utc and self.exit_utc and self.exit_utc < self.entry_utc:
            raise ValueError("Trade exit precedes entry")
        return self


def sum_amounts(values) -> float:
    try:
        total = fsum(values)
    except OverflowError:
        raise ValueError("Amount exceeds the finite range") from None
    if not isfinite(total):
        raise ValueError("Amount exceeds the finite range")
    return total


class Result(Payload):
    checks: Annotated[list[Check], Field(min_length=1)]
    conditions: Conditions
    unit: Text
    report: FreeText | None = Field(default=None, description="Plain text, including Markdown source.")
    trades: list[Trade] | None = None

    def summaries(self) -> dict:
        rates = [
            check.net_profit / check.turnover * 100
            for check in self.checks
            if check.turnover
        ]
        if any(not isfinite(rate) for rate in rates):
            raise ValueError("Return rate exceeds the finite range")
        count = sum(check.trade_count for check in self.checks)
        if count > 2**63 - 1:
            raise ValueError("Total trade count exceeds SQLite integer range")
        wins = sum(check.winning_trades for check in self.checks)
        return {
            "mean_return_pct": sum_amounts(rate / len(rates) for rate in rates) if rates else None,
            "net_profit": sum_amounts(check.net_profit for check in self.checks),
            "trade_count": count,
            "win_rate_pct": 100 * wins / count if count else None,
        }

    @model_validator(mode="after")
    def validate_aggregates(self):
        self.summaries()
        sum_amounts(check.fees for check in self.checks)
        sum_amounts(check.turnover for check in self.checks if check.turnover is not None)
        return self


class NodeDetail(NodeResponse):
    results: Result | None


class RecordedResult(NodeResponse):
    results: Result
