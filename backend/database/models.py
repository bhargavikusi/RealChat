"""Imports every model module so Base.metadata is complete.

Alembic's env.py imports this; add each new model module here.
"""

from backend.modules.activity_alerts import models as activity_alerts  # noqa: F401
from backend.modules.admin import models as admin  # noqa: F401
from backend.modules.chat import models as chat  # noqa: F401
from backend.modules.chat_requests import models as chat_requests  # noqa: F401
from backend.modules.coins import models as coins  # noqa: F401
from backend.modules.direct_messages import models as direct_messages  # noqa: F401
from backend.modules.matching import models as matching  # noqa: F401
from backend.modules.moderation import models as moderation  # noqa: F401
from backend.modules.payments import models as payments  # noqa: F401
from backend.modules.people import models as people  # noqa: F401
from backend.modules.reminders import models as reminders  # noqa: F401
from backend.modules.users import models as users  # noqa: F401
