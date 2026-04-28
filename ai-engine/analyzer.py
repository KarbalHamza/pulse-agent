from __future__ import annotations

import math
from typing import List, Optional, Dict, Any

import numpy as np
from scipy import stats

from models import IssuePayload, AnalysisResult


class AnomalyDetector:
    """Statistical anomaly detection utilities."""

    @staticmethod
    def compute_zscore(values: List[float]) -> float:
        """
        Compute the Z-score of the last value relative to the rest of the series.
        Returns 0.0 if the series has fewer than 2 points or zero variance.
        """
        if not values or len(values) < 2:
            return 0.0
        arr = np.array(values, dtype=float)
        mean = float(np.mean(arr[:-1]))
        std = float(np.std(arr[:-1], ddof=1))
        if std == 0:
            return 0.0
        return float((arr[-1] - mean) / std)

    @staticmethod
    def compute_moving_average(values: List[float], window: int = 7) -> float:
        """
        Compute the moving average of the last `window` values.
        Returns the mean of all values if fewer than `window` points exist.
        """
        if not values:
            return 0.0
        arr = np.array(values[-window:], dtype=float)
        return float(np.mean(arr))

    @staticmethod
    def detect_price_anomaly(prices: List[float]) -> Dict[str, Any]:
        """
        Detect if the last price in the series is anomalous.
        Returns {anomaly: bool, zscore: float, direction: str, confidence: float}
        """
        if not prices or len(prices) < 3:
            return {"anomaly": False, "zscore": 0.0, "direction": "none", "confidence": 0.0}

        arr = np.array(prices, dtype=float)
        zscore = AnomalyDetector.compute_zscore(prices)

        anomaly = abs(zscore) > 2.0
        direction = "increased" if zscore > 0 else "decreased" if zscore < 0 else "none"

        # Confidence scales with the magnitude of the Z-score
        confidence = min(1.0, abs(zscore) / 4.0)

        return {
            "anomaly": anomaly,
            "zscore": round(zscore, 4),
            "direction": direction,
            "confidence": round(confidence, 4),
            "mean": round(float(np.mean(arr[:-1])), 4),
            "std": round(float(np.std(arr[:-1], ddof=1)), 4),
            "last_value": round(float(arr[-1]), 4),
        }

    @staticmethod
    def detect_traffic_drop(values: List[float]) -> Dict[str, Any]:
        """
        Detect a significant drop in traffic (or any positive metric).
        Uses Mann-Kendall-like simple approach: compares last window average to historical average.
        """
        if not values or len(values) < 5:
            return {"drop_detected": False, "drop_pct": 0.0, "zscore": 0.0}

        arr = np.array(values, dtype=float)
        historical_mean = float(np.mean(arr[:-3]))
        recent_mean = float(np.mean(arr[-3:]))

        if historical_mean == 0:
            return {"drop_detected": False, "drop_pct": 0.0, "zscore": 0.0}

        drop_pct = ((historical_mean - recent_mean) / historical_mean) * 100
        zscore = AnomalyDetector.compute_zscore(values)

        drop_detected = drop_pct > 25 and zscore < -1.5

        return {
            "drop_detected": drop_detected,
            "drop_pct": round(drop_pct, 2),
            "zscore": round(zscore, 4),
            "historical_mean": round(historical_mean, 4),
            "recent_mean": round(recent_mean, 4),
        }


class IssueAnalyzer:
    """
    Analyzes Shopify monitoring issues and produces structured root cause + remediation.
    """

    # Severity numeric weights for upgrade/downgrade logic
    SEVERITY_WEIGHT = {"info": 0, "warning": 1, "critical": 2}

    def __init__(self):
        self.detector = AnomalyDetector()

    def analyze(self, payload: IssuePayload) -> AnalysisResult:
        """
        Route issue to the appropriate analysis method based on issue_type.
        Falls back to generic analysis if no specific handler matches.
        """
        issue_type = (payload.issue_type or "").lower()

        handlers = [
            (["zero_price"], self._analyze_zero_price),
            (["inverted_pricing"], self._analyze_inverted_pricing),
            (["suspicious_discount", "price_discount"], self._analyze_suspicious_discount),
            (["price_anomaly"], self._analyze_price_anomaly),
            (["add_to_cart_disabled", "add_to_cart_failed", "missing_add_to_cart", "add_to_cart"], self._analyze_cart_issue),
            (["checkout_load_timeout", "checkout_timeout", "checkout_errors", "checkout"], self._analyze_checkout_issue),
            (["js_errors", "js_error"], self._analyze_js_errors),
            (["visual_diff", "visual_regression"], self._analyze_visual_diff),
            (["broken_images", "missing_images", "broken_product_images", "no_image", "product_no_image"], self._analyze_broken_images),
            (["negative_inventory"], self._analyze_negative_inventory),
            (["no_product_link"], self._analyze_no_product_link),
            (["performance"], self._analyze_performance),
            (["price_anomaly", "price"], self._analyze_price_anomaly),
        ]

        for keywords, handler in handlers:
            if any(kw in issue_type for kw in keywords):
                return handler(payload)

        return self._analyze_generic(payload)

    def _severity_from_weight(self, weight: int) -> str:
        for k, v in self.SEVERITY_WEIGHT.items():
            if v == weight:
                return k
        return "warning"

    def _upgrade_severity(self, current: str, target: str) -> str:
        return target if self.SEVERITY_WEIGHT.get(target, 0) > self.SEVERITY_WEIGHT.get(current, 0) else current

    # ------------------------------------------------------------------ #
    #  Issue-specific analyzers                                            #
    # ------------------------------------------------------------------ #

    def _analyze_zero_price(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        product_title = details.get("title", "Unknown product")
        variant_title = details.get("variantTitle", "")

        # Check if metrics_history shows this is recent (sudden drop to 0)
        prices = []
        for m in (payload.metrics_history or []):
            if "avg_price" in m:
                try:
                    prices.append(float(m["avg_price"]))
                except (ValueError, TypeError):
                    pass

        sudden = False
        if prices and len(prices) >= 2:
            result = self.detector.detect_price_anomaly(prices)
            sudden = result.get("anomaly", False) and result.get("direction") == "decreased"

        root_cause = (
            f'Product "{product_title}" (variant: {variant_title}) has price set to $0.00. '
            + ("This appears to be a sudden drop, likely caused by a bulk price update or CSV import error." if sudden
               else "This may be a manual data entry error or result of a Shopify bulk editor operation.")
        )

        return AnalysisResult(
            root_cause=root_cause,
            severity="critical",
            fix_suggestion=(
                "1. Go to Shopify Admin → Products → find the affected product.\n"
                "2. Edit the variant price to the correct value.\n"
                "3. If this affected multiple products, check Admin → Analytics → Reports → Bulk edit history.\n"
                "4. Review recent CSV imports in Admin → Products → Import.\n"
                "5. Consider enabling Shopify's price change notifications."
            ),
            impact="Products are appearing as free — customers may attempt to exploit the $0 price. Direct financial loss risk.",
            confidence=0.95,
            tags=["pricing", "zero_price", "critical", "bulk_update" if sudden else "data_entry"],
        )

    def _analyze_inverted_pricing(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        price = details.get("price", "?")
        compare_at = details.get("compareAtPrice", "?")
        product_title = details.get("title", "Unknown product")

        return AnalysisResult(
            root_cause=(
                f'Product "{product_title}" has compare_at_price ({compare_at}) lower than actual price ({price}). '
                "This typically results from a CSV import where the price and compare_at_price columns were swapped, "
                "or a manual data entry error."
            ),
            severity="critical",
            fix_suggestion=(
                "1. Go to Shopify Admin → Products → find the affected product.\n"
                "2. Correct the Price and Compare at price fields (compare_at_price should be the original/higher price).\n"
                "3. If from CSV import, verify column headers in your import template.\n"
                "4. Use Shopify's bulk editor to audit other products for the same issue."
            ),
            impact=(
                "The storefront shows a misleading sale badge where the 'original' price appears lower than the sale price. "
                "This undermines customer trust and violates advertising standards in some regions."
            ),
            confidence=0.92,
            tags=["pricing", "inverted_pricing", "data_error", "csv_import"],
        )

    def _analyze_suspicious_discount(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        product_title = details.get("title", "Unknown")
        discount_pct = details.get("discountPct", "?")
        price = details.get("price", "?")
        compare_at = details.get("compareAtPrice", "?")

        return AnalysisResult(
            root_cause=(
                f'Product "{product_title}" shows a {discount_pct}% discount (price: {price}, compare_at_price: {compare_at}). '
                "A discount exceeding 50% may indicate the price was incorrectly reduced — possibly from a bulk edit, "
                "automation rule, or Shopify Flow action."
            ),
            severity="warning",
            fix_suggestion=(
                "1. Verify the intended sale price for this product.\n"
                "2. Check Shopify Flow / automation for active discount rules.\n"
                "3. Review recent bulk edit history in Admin → Analytics.\n"
                "4. Correct the price if it was unintentionally discounted."
            ),
            impact="Potential revenue loss if the deep discount is unintentional. May also trigger Shopify's 'sale' badge.",
            confidence=0.78,
            tags=["pricing", "suspicious_discount", "automation"],
        )

    def _analyze_price_anomaly(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        product_title = details.get("product_title") or details.get("title", "Unknown")
        current_price = details.get("current_price") or details.get("price", "?")
        days = details.get("historyDays", 30)

        # Compute Z-score from metrics_history (list of {value: float} or {avg_price: float})
        prices = []
        for m in (payload.metrics_history or []):
            for key in ("value", "avg_price", "price"):
                if key in m:
                    try:
                        prices.append(float(m[key]))
                    except (ValueError, TypeError):
                        pass
                    break

        # Also try current_price as last value
        if current_price != "?":
            try:
                prices.append(float(str(current_price).replace(",", "")))
            except (ValueError, TypeError):
                pass

        zscore_val = 0.0
        direction = details.get("direction", "changed")
        ma_info = ""
        anomaly_info = ""

        if len(prices) >= 3:
            anomaly = self.detector.detect_price_anomaly(prices)
            zscore_val = anomaly["zscore"]
            direction = anomaly["direction"]
            ma = self.detector.compute_moving_average(prices)
            historical_avg = sum(prices[:-1]) / len(prices[:-1]) if len(prices) > 1 else prices[0]
            ma_info = f" 7-day moving average: {ma:.2f} MAD. Historical average: {historical_avg:.2f} MAD."
            anomaly_info = f" Z-score: {zscore_val:.2f} (threshold: ±2.0)."

        zscore = round(zscore_val, 2) if zscore_val else details.get("zScore", "?")
        avg_price = details.get("currentAvgPrice", current_price)
        severity = "critical" if abs(zscore_val) > 3 else "warning" if abs(zscore_val) > 2 else "info"
        confidence = min(0.97, 0.5 + abs(zscore_val) * 0.1) if zscore_val else 0.72

        return AnalysisResult(
            root_cause=(
                f'Product "{product_title}" price has {direction} abnormally — current price: {current_price} MAD.'
                f"{anomaly_info}{ma_info} "
                "This statistical deviation suggests an accidental bulk edit, a misconfigured discount rule, "
                "or a third-party repricing app that applied an incorrect formula."
            ),
            severity=severity,
            fix_suggestion=(
                f"1. Go to Shopify Admin → Products → \"{product_title}\" and verify the price manually.\n"
                "2. Check Admin → Settings → Activity log for recent price changes.\n"
                "3. Review any active Shopify Flow automations or repricing apps.\n"
                "4. If part of a bulk edit, use Admin → Products → Bulk editor to restore correct prices.\n"
                "5. Check active discount codes or automatic discounts that may be stacking incorrectly."
            ),
            impact=(
                f"An incorrect price on \"{product_title}\" directly impacts revenue. "
                "If too low: you lose margin on every sale. If too high: customers abandon and go to competitors."
            ),
            confidence=confidence,
            tags=["pricing", "anomaly", "statistical", "zscore"],
        )

    def _analyze_cart_issue(self, payload: IssuePayload) -> AnalysisResult:
        issue_type = payload.issue_type.lower()
        error_logs = " ".join(payload.error_logs or []).lower()
        details = payload.details or {}

        has_js_error = any(p in error_logs for p in ["uncaught", "typeerror", "referenceerror", "syntaxerror"])

        if "disabled" in issue_type:
            root_cause = (
                "The add-to-cart button has the HTML 'disabled' attribute. This usually means the product variant "
                "is out of stock, pre-order only, or a theme/app is disabling it due to an inventory or subscription rule."
            )
            fix_suggestion = (
                "1. Check product inventory in Admin → Products → Inventory.\n"
                "2. Verify that the selected variant is in stock (inventory_quantity > 0 or 'Continue selling when out of stock' is enabled).\n"
                "3. If using a subscription app (e.g., Recharge), verify it hasn't locked the button.\n"
                "4. Inspect the button's disabled condition in the theme Liquid code."
            )
            impact = "Customers on this product page cannot add to cart — 100% conversion loss on this page."
            confidence = 0.88
            tags = ["cart", "disabled_button", "inventory"]
        elif has_js_error:
            root_cause = (
                "A JavaScript error in the cart handler is preventing the add-to-cart action from completing. "
                f"Error signals in logs: {error_logs[:200] if error_logs else 'see error_logs field'}. "
                "Likely caused by a conflict between a recently installed/updated app and the theme's cart.js."
            )
            fix_suggestion = (
                "1. Open the store in Chrome → DevTools → Console, add a product to cart, and capture the exact JS error.\n"
                "2. Disable recently installed apps one-by-one and retest.\n"
                "3. Check if the theme was recently updated — compare with a backup version.\n"
                "4. Look for duplicate cart event listeners in theme.js / cart.js."
            )
            impact = "Add-to-cart is broken — customers cannot purchase. Direct revenue impact."
            confidence = 0.87
            tags = ["cart", "js_error", "app_conflict", "revenue_impact"]
        else:
            root_cause = (
                "The add-to-cart flow failed to produce expected feedback (cart drawer or redirect to /cart). "
                "This may be a theme rendering issue or an AJAX cart endpoint returning an error."
            )
            fix_suggestion = (
                "1. Test add-to-cart on the storefront manually.\n"
                "2. Open Network tab in DevTools and check the response to /cart/add.js.\n"
                "3. Verify theme cart settings (cart type: drawer vs. redirect) in theme customizer.\n"
                "4. Check for theme JavaScript errors after clicking."
            )
            impact = "Add-to-cart may be silently failing — customers may believe they added items but cart is empty."
            confidence = 0.70
            tags = ["cart", "ajax", "theme"]

        return AnalysisResult(
            root_cause=root_cause,
            severity="critical",
            fix_suggestion=fix_suggestion,
            impact=impact,
            confidence=confidence,
            tags=tags,
        )

    def _analyze_checkout_issue(self, payload: IssuePayload) -> AnalysisResult:
        issue_type = payload.issue_type.lower()
        details = payload.details or {}

        if "timeout" in issue_type or "load" in issue_type:
            root_cause = (
                "The Shopify checkout page is timing out or taking too long to load. "
                "Common causes: (1) A third-party checkout extension/app is blocking page render, "
                "(2) Shopify Payments or a payment gateway is experiencing degraded performance, "
                "(3) A heavy custom script injected via checkout.liquid is blocking execution."
            )
            fix_suggestion = (
                "1. Check https://www.shopifystatus.com/ for any ongoing incidents.\n"
                "2. In Shopify Admin → Settings → Checkout → Customizations, disable recently added extensions.\n"
                "3. Remove any custom scripts from checkout.liquid (Shopify Plus) temporarily.\n"
                "4. Test checkout in an incognito window and note which scripts load slowly in Network tab.\n"
                "5. Contact Shopify Support if the issue persists without any custom scripts."
            )
            severity = "critical"
            confidence = 0.82
            tags = ["checkout", "timeout", "performance", "third_party_script"]
        else:
            # Error messages on checkout page
            error_details = details.get("details", [])
            root_cause = (
                "The checkout page is displaying error messages. "
                + (f"Detected error elements: {error_details[:3]}. " if error_details else "")
                + "This may be caused by an invalid cart state, payment gateway misconfiguration, or checkout validation failures."
            )
            fix_suggestion = (
                "1. Test checkout manually and note the exact error message displayed.\n"
                "2. Check Admin → Settings → Payments for payment provider status.\n"
                "3. Verify shipping zones and rates are configured for your target markets.\n"
                "4. Check if the error appears only for specific products or cart combinations.\n"
                "5. Review checkout customizations for validation rules that may be too strict."
            )
            severity = "critical"
            confidence = 0.75
            tags = ["checkout", "error_message", "payment"]

        return AnalysisResult(
            root_cause=root_cause,
            severity=severity,
            fix_suggestion=fix_suggestion,
            impact="Customers cannot complete purchases — maximum revenue impact. Every minute of checkout downtime is lost sales.",
            confidence=confidence,
            tags=tags,
        )

    def _analyze_js_errors(self, payload: IssuePayload) -> AnalysisResult:
        error_logs = payload.error_logs or []
        details = payload.details or {}
        step = details.get("step", payload.check_result.get("name", "page") if payload.check_result else "page")

        # Categorize error types
        type_errors = [e for e in error_logs if "TypeError" in e]
        ref_errors = [e for e in error_logs if "ReferenceError" in e]
        uncaught = [e for e in error_logs if "Uncaught" in e]

        dominant = (
            "TypeError" if type_errors else
            "ReferenceError" if ref_errors else
            "Uncaught error"
        )
        sample = (type_errors or ref_errors or uncaught or error_logs)[:2]

        root_cause = (
            f"JavaScript {dominant}(s) detected on the {step}. "
            + (f"Sample errors: {sample}. " if sample else "")
            + "This often results from a theme/app update that introduced a breaking change, "
            "or a missing/incorrectly loaded JavaScript dependency."
        )

        return AnalysisResult(
            root_cause=root_cause,
            severity=payload.severity,
            fix_suggestion=(
                "1. Open Chrome DevTools → Console on the affected page and capture the full error and stack trace.\n"
                "2. Identify the script file and line number from the stack trace.\n"
                "3. If from a third-party app, contact the app developer with the error details.\n"
                "4. If from the theme, compare with a backup and revert the change.\n"
                "5. Use Shopify's Theme Editor to disable sections/apps one by one to isolate the cause."
            ),
            impact="JavaScript errors can silently break features like cart, product filtering, or checkout — degrading user experience.",
            confidence=0.80,
            tags=["js_error", dominant.lower().replace(" ", "_"), step.replace(" ", "_")],
        )

    def _analyze_visual_diff(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        check_result = payload.check_result or {}
        diff = details.get("diff") or check_result.get("visualDiff") or 0
        diff_pct = f"{float(diff) * 100:.1f}%" if diff else "significant"
        step = details.get("step", "page")

        return AnalysisResult(
            root_cause=(
                f"The {step} has changed visually by {diff_pct} compared to the previous screenshot baseline. "
                "This indicates a theme update, section change, or banner/popup that was recently enabled. "
                "While some visual changes are expected, large diffs may indicate an unintended layout break."
            ),
            severity="warning",
            fix_suggestion=(
                "1. Compare the current screenshot with the baseline screenshot in the Pulse dashboard.\n"
                "2. Check the Shopify theme activity log for recent publishes or edits.\n"
                "3. If the change is unintended, revert the theme to the previous version.\n"
                "4. If intentional, update the visual baseline in Pulse settings."
            ),
            impact="Layout changes can confuse returning customers and may indicate broken sections or unintended content showing.",
            confidence=0.73,
            tags=["visual_regression", "theme", "layout"],
        )

    def _analyze_broken_images(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        count = details.get("count", len(details.get("details", [])))
        urls = details.get("details", [])[:3]
        product_title = details.get("product_title") or details.get("title", "Unknown product")
        price = details.get("price", "")

        # Severity upgrade if product has a significant price (high-value product with no image = more urgent)
        severity = "warning"
        confidence = 0.82
        try:
            if price and float(str(price).replace(",", "")) > 500:
                severity = "critical"
                confidence = 0.91
        except (ValueError, TypeError):
            pass

        price_context = f" (price: {price} MAD)" if price else ""

        return AnalysisResult(
            root_cause=(
                f'Product "{product_title}"{price_context} has no images uploaded. '
                + (f"Also detected broken image URLs: {urls}. " if urls else "")
                + "Most likely cause: the product was created without uploading media, "
                "or images were deleted from Shopify's file system while the product remained active."
            ),
            severity=severity,
            fix_suggestion=(
                f"1. Go to Shopify Admin → Products → \"{product_title}\".\n"
                "2. Click 'Add media' and upload at least one high-quality product image.\n"
                "3. Recommended: add 3-5 images (front, back, lifestyle, detail).\n"
                "4. If images existed before, check Shopify Admin → Settings → Files for deleted media.\n"
                "5. After uploading, verify the product page on the storefront."
            ),
            impact=(
                f"Products without images have significantly lower conversion rates. "
                f"Customers browsing \"{product_title}\" see an empty placeholder — most will leave without purchasing."
            ),
            confidence=confidence,
            tags=["images", "product_media", "conversion", "ux"],
        )

    def _analyze_negative_inventory(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        inventory = details.get("inventory", "?")
        product_title = details.get("title", "Unknown")
        variant_title = details.get("variantTitle", "")

        return AnalysisResult(
            root_cause=(
                f'Product "{product_title}" (variant: {variant_title}) has negative inventory ({inventory}). '
                "This occurs when 'Track quantity' is enabled and the variant has sold more units than were stocked — "
                "either due to overselling, manual inventory adjustments, or inventory sync errors from a 3PL/ERP integration."
            ),
            severity="warning",
            fix_suggestion=(
                "1. In Admin → Products → Inventory, manually adjust the inventory to the correct quantity.\n"
                "2. Check inventory adjustment history for the variant.\n"
                "3. If using a 3PL or ERP integration, verify the sync is working correctly.\n"
                "4. Consider enabling 'Stop selling when out of stock' to prevent future overselling."
            ),
            impact="Negative inventory may indicate overselling — you may be accepting orders you cannot fulfill.",
            confidence=0.85,
            tags=["inventory", "oversell", "fulfillment_risk"],
        )

    def _analyze_no_product_link(self, payload: IssuePayload) -> AnalysisResult:
        return AnalysisResult(
            root_cause=(
                "No product links were found on the homepage. The Pulse synthetic test could not navigate to a product page. "
                "This may mean the homepage is empty (no collections/products displayed), "
                "or the product card HTML structure doesn't match expected selectors (custom theme)."
            ),
            severity="warning",
            fix_suggestion=(
                "1. Verify the homepage has featured products or a collection section.\n"
                "2. If using a custom theme, contact Pulse support to add a custom selector for your theme's product cards.\n"
                "3. Check if homepage sections are loading correctly (no blank sections)."
            ),
            impact="Synthetic tests cannot validate the product and cart flow — monitoring coverage is reduced.",
            confidence=0.65,
            tags=["homepage", "navigation", "monitoring_gap"],
        )

    def _analyze_performance(self, payload: IssuePayload) -> AnalysisResult:
        details = payload.details or {}
        duration = details.get("duration", 0)
        step = details.get("step", "page")

        severity = "critical" if duration and int(duration) > 10000 else "warning"

        return AnalysisResult(
            root_cause=(
                f"The {step} took {duration}ms to load, exceeding the {'critical (10s)' if severity == 'critical' else 'warning (5s)'} threshold. "
                "Likely causes: unoptimized images, too many third-party scripts (analytics, chat, reviews), "
                "large Liquid template render time, or slow Shopify app extensions."
            ),
            severity=severity,
            fix_suggestion=(
                "1. Run the URL through Google PageSpeed Insights (pagespeed.web.dev) for a detailed report.\n"
                "2. In Shopify Admin → Online Store → Themes → Actions → Audit, identify heavy scripts.\n"
                "3. Compress images using Shopify's built-in compression or an image optimizer app.\n"
                "4. Defer non-critical scripts (analytics, chat) using `async` or `defer` attributes.\n"
                "5. Consider removing unused Shopify apps — each active app may inject scripts."
            ),
            impact=(
                "Slow pages increase bounce rate and reduce conversion. "
                "Google uses page speed as a ranking factor — slow pages also hurt SEO."
            ),
            confidence=0.88,
            tags=["performance", "page_speed", step.replace(" ", "_")],
        )

    def _analyze_generic(self, payload: IssuePayload) -> AnalysisResult:
        return AnalysisResult(
            root_cause=(
                f"An issue of type '{payload.issue_type}' was detected on {payload.store_domain}. "
                "No specific pattern matched — manual investigation is recommended."
            ),
            severity=payload.severity,
            fix_suggestion=(
                "1. Review the full issue details in the Pulse dashboard.\n"
                "2. Check the Shopify Admin activity log for recent changes.\n"
                "3. Test the affected functionality manually on the storefront.\n"
                "4. Contact Pulse support if you need assistance diagnosing this issue type."
            ),
            impact="Impact unknown — investigate to determine urgency.",
            confidence=0.40,
            tags=[payload.issue_type.lower(), "unclassified"],
        )
