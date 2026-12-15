"""Literal-value pins for the authority-gate dispatch counters (CIT-817).

The step runner's authority gate counts, in the ``Citadel/Workflows`` namespace
and with the same dimensions as the release and approval gates, how often it ran
(``Evaluated``), how often strict would have refused a dispatch that shadow let
through (``WouldBlock``) and how often strict refused (``Refused``). Dashboards
and the soak read these names, so a rename is a breaking change.
"""
from common import metrics_constants as mc


def test_authority_dispatch_metric_names_are_pinned():
    assert mc.METRIC_AUTHORITY_DISPATCH_EVALUATED == 'AuthorityDispatchEvaluated'
    assert mc.METRIC_AUTHORITY_DISPATCH_WOULD_BLOCK == 'AuthorityDispatchWouldBlock'
    assert mc.METRIC_AUTHORITY_DISPATCH_REFUSED == 'AuthorityDispatchRefused'


def test_authority_dispatch_metrics_share_the_gate_namespace():
    assert mc.METRIC_NAMESPACE == 'Citadel/Workflows'


def test_authority_dispatch_names_do_not_collide_with_the_other_gates():
    names = {
        mc.METRIC_AUTHORITY_DISPATCH_EVALUATED,
        mc.METRIC_AUTHORITY_DISPATCH_WOULD_BLOCK,
        mc.METRIC_AUTHORITY_DISPATCH_REFUSED,
        mc.METRIC_RELEASE_DISPATCH_EVALUATED,
        mc.METRIC_APPROVAL_DISPATCH_EVALUATED,
    }
    assert len(names) == 5
