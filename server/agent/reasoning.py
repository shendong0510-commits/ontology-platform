"""Reasoning levels a chat model accepts on its configured API."""

from typing import Any, Literal, Self, get_args

from pydantic import Field, model_validator

from server.kernel.ontology.models import StrictModel

ReasoningEffort = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]


class ReasoningOptions(StrictModel):
    levels: list[ReasoningEffort] = Field(max_length=7)
    defaultLevel: ReasoningEffort | None = None

    @model_validator(mode="after")
    def check_levels(self) -> Self:
        if len(set(self.levels)) != len(self.levels) or (
            self.defaultLevel is not None and self.defaultLevel not in self.levels
        ):
            raise ValueError("推理等级不可重复，默认值须在支持的等级内")
        return self


DEEPSEEK_REASONING = ReasoningOptions(levels=["off", "low", "high", "max"], defaultLevel="high")


def gateway_reasoning(model: dict[str, Any]) -> dict[str, Any]:
    """Use the gateway's wire values. In chat completions 'none' explicitly disables reasoning."""
    effort = model.get("effort")
    if not isinstance(effort, dict) or not isinstance(effort.get("supported_levels"), list):
        return {"levels": []}
    known = {"none", *get_args(ReasoningEffort)} - {"off"}
    levels = list(
        dict.fromkeys(
            "off" if level == "none" else level
            for level in effort["supported_levels"]
            if isinstance(level, str) and level in known
        )
    )
    default = effort.get("default_level")
    default = "off" if default == "none" else default
    return {"levels": levels, **({"defaultLevel": default} if default in levels else {})}
