# -*- coding: utf-8 -*-

#  This file is part of the Calibre-Web (https://github.com/janeczku/calibre-web)
#    Copyright (C) 2018-2020 OzzieIsaacs
#
#  This program is free software: you can redistribute it and/or modify
#  it under the terms of the GNU General Public License as published by
#  the Free Software Foundation, either version 3 of the License, or
#  (at your option) any later version.
#
#  This program is distributed in the hope that it will be useful,
#  but WITHOUT ANY WARRANTY; without even the implied warranty of
#  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
#  GNU General Public License for more details.
#
#  You should have received a copy of the GNU General Public License
#  along with this program. If not, see <http://www.gnu.org/licenses/>.

from flask import render_template, g, abort, request
from flask_babel import gettext as _
from .cw_login import current_user
from sqlalchemy.sql.expression import or_

from . import config, logger, ub


log = logger.create()

def get_sidebar_config():
    simple = bool([e for e in ['kindle', 'tolino', "kobo", "bookeen"]
                   if (e in request.headers.get('User-Agent', "").lower())])
    g.shelves_access = ub.session.query(ub.Shelf).filter(
        or_(ub.Shelf.is_public == 1, ub.Shelf.user_id == current_user.id)).order_by(ub.Shelf.name).all()

    return simple


# Returns the template for rendering and includes the instance name
def render_title_template(*args, **kwargs):
    simple = get_sidebar_config()
    if args and args[0] == 'index.html':
        kwargs.update(_get_filter_data())
    try:
        return render_template(instance=config.config_calibre_web_title, simple=simple,
                               accept=config.config_upload_formats.split(','),
                               config=config,
                               *args, **kwargs)
    except PermissionError:
        log.error("No permission to access {} file.".format(args[0]))
        abort(403)


def _get_filter_data():
    from . import calibre_db, db, isoLanguages
    from babel import Locale
    try:
        locale = Locale.parse(str(g.get('babel_locale', 'en')))
    except Exception:
        locale = Locale('en')
    try:
        session = calibre_db.session
        filter_tags = session.query(db.Tags).order_by(db.Tags.name).all()
        filter_authors = session.query(db.Authors).order_by(db.Authors.sort).all()
        filter_series = session.query(db.Series).order_by(db.Series.sort).all()
        filter_publishers = session.query(db.Publishers).order_by(db.Publishers.name).all()
        raw_languages = session.query(db.Languages).order_by(db.Languages.lang_code).all()
        filter_languages = []
        for lang in raw_languages:
            lang.display_name = isoLanguages.get_language_name(locale, lang.lang_code)
            filter_languages.append(lang)
        filter_languages.sort(key=lambda l: l.display_name)
    except Exception as e:
        log.warning("Could not load filter data from calibre database: %s", e, exc_info=True)
        return {}
    return {
        'filter_tags': filter_tags,
        'filter_authors': filter_authors,
        'filter_series': filter_series,
        'filter_publishers': filter_publishers,
        'filter_languages': filter_languages,
    }
