from typing import List, Optional, Dict, Any
from pydantic import BaseModel, Field


class IssuePayload(BaseModel):
    issue_type: str = Field(..., description="Type of the detected issue (e.g., 'zero_price', 'add_to_cart_disabled')")
    severity: str = Field(..., description="Reported severity: 'info', 'warning', or 'critical'")
    store_domain: str = Field(..., description="Shopify store domain (e.g., 'mystore.myshopify.com')")
    details: Dict[str, Any] = Field(default_factory=dict, description="Issue-specific detail fields")
    metrics_history: Optional[List[Dict[str, Any]]] = Field(
        default=None,
        description="Historical metric records (e.g., price_metrics, traffic data) for trend analysis"
    )
    error_logs: Optional[List[str]] = Field(
        default=None,
        description="Console or server error log lines captured during the check"
    )
    check_result: Optional[Dict[str, Any]] = Field(
        default=None,
        description="Full structured result from the synthetic test or scan that produced this issue"
    )


class AnalysisResult(BaseModel):
    root_cause: str = Field(..., description="Precise root cause explanation, not generic")
    severity: str = Field(..., description="Adjusted severity: 'info', 'warning', or 'critical'")
    fix_suggestion: str = Field(..., description="Actionable step-by-step fix suggestion")
    impact: str = Field(..., description="Business/user impact description")
    confidence: float = Field(..., ge=0.0, le=1.0, description="Confidence in the analysis (0.0–1.0)")
    tags: List[str] = Field(default_factory=list, description="Short tags for categorization (e.g., 'pricing', 'cart', 'js_error')")


class HealthResponse(BaseModel):
    status: str
    version: str
    model: str
