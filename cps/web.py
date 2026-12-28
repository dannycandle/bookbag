#  This file is part of the Calibre-Web (https://github.com/janeczku/calibre-web)
#    Copyright (C) 2018-2019 OzzieIsaacs, cervinko, jkrehm, bodybybuddha, ok11,
#                            andy29485, idalin, Kyosfonica, wuqi, Kennyl, lemmsh,
#                            falgh1, grunjol, csitko, ytils, xybydy, trasba, vrabe,
#                            ruben-herold, marblepebble, JackED42, SiphonSquirrel,
#                            apetresc, nanu-c, mutschler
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

import os
import re
import json
import mimetypes
import random
import time
from datetime import datetime, timezone
import chardet  # dependency of requests
import copy
from importlib.metadata import metadata

from flask import Blueprint, jsonify, request, redirect, send_from_directory, make_response, flash, abort, url_for
from flask import get_flashed_messages
from flask import session as flask_session
from flask_babel import gettext as _
from flask_babel import get_locale
from .cw_login import login_user, logout_user, current_user
from flask_limiter import RateLimitExceeded
from flask_limiter.util import get_remote_address
from sqlalchemy import Integer, select
from sqlalchemy.exc import IntegrityError, InvalidRequestError, OperationalError
from sqlalchemy.sql.expression import text, func, false, true, not_, and_, or_, case
from sqlalchemy.orm.attributes import flag_modified
from sqlalchemy.sql.functions import coalesce
from werkzeug.datastructures import Headers
from werkzeug.security import generate_password_hash, check_password_hash

from . import constants, logger, isoLanguages, services
from . import db, ub, config, app
from . import calibre_db, kobo_sync_status
from .gdriveutils import getFileFromEbooksFolder, do_gdrive_download
from .helper import check_valid_domain, check_email, check_username, \
    get_book_cover, get_series_cover_thumbnail, get_download_link, send_mail, generate_random_password, \
    send_registration_mail, send_registration_code, check_send_to_ereader, check_read_formats, \
    valid_email, edit_book_read_status, valid_password, send_reset_code, verify_reset_code, \
    complete_password_reset
from .pagination import Pagination
from .redirect import get_redirect_location
from .cw_babel import get_available_locale
from .usermanagement import login_required_if_no_ano
from .kobo_sync_status import remove_synced_book
from .render_template import render_title_template
from .kobo_sync_status import change_archived_books
from . import limiter
from .services.worker import WorkerThread
from .tasks_status import render_task_status
from .usermanagement import user_login_required
from .string_helper import strip_whitespaces


feature_support = {
    'ldap': bool(services.ldap),
    'goodreads': bool(services.goodreads_support),
    'kobo': bool(services.kobo)
}

try:
    from .oauth_bb import oauth_check, register_user_with_oauth, logout_oauth_user, get_oauth_status

    feature_support['oauth'] = True
except ImportError:
    feature_support['oauth'] = False
    oauth_check = {}
    register_user_with_oauth = logout_oauth_user = get_oauth_status = None

from functools import wraps

try:
    from natsort import natsorted as sort
except ImportError:
    sort = sorted  # Just use regular sort then, may cause issues with badly named pages in cbz/cbr files


sql_version = metadata("sqlalchemy")["Version"]
sqlalchemy_version2 = ([int(x) if x.isnumeric() else 0 for x in sql_version.split('.')[:3]] >= [2, 0, 0])


@app.after_request
def add_security_headers(resp):
    default_src = ([host.strip() for host in config.config_trustedhosts.split(',') if host] +
                   ["'self'", "'unsafe-inline'", "'unsafe-eval'"])
    csp = "default-src " + ' '.join(default_src)
    if request.endpoint == "web.read_book" and config.config_use_google_drive:
        csp +=" blob: "
    csp += "; font-src 'self' data:"
    if request.endpoint == "web.read_book":
        csp += " blob: https://fonts.bunny.net"
    csp += "; img-src 'self'"
    if request.path.startswith("/author/") and config.config_use_goodreads:
        csp += " images.gr-assets.com i.gr-assets.com s.gr-assets.com"
    csp += " data:"
    if request.endpoint == "edit-book.show_edit_book" or config.config_use_google_drive:
        csp += " *"
    if request.endpoint == "web.read_book":
        csp += " blob: ; style-src-elem 'self' blob: 'unsafe-inline' https://fonts.bunny.net"
    csp += "; object-src 'none';"
    resp.headers['Content-Security-Policy'] = csp
    resp.headers['X-Content-Type-Options'] = 'nosniff'
    resp.headers['X-Frame-Options'] = 'SAMEORIGIN'
    resp.headers['X-XSS-Protection'] = '1; mode=block'
    resp.headers['Strict-Transport-Security'] = 'max-age=31536000'
    return resp


web = Blueprint('web', __name__)

log = logger.create()


# ################################### Login logic and rights management ###############################################


def download_required(f):
    @wraps(f)
    def inner(*args, **kwargs):
        if current_user.role_download():
            return f(*args, **kwargs)
        abort(403)

    return inner


def viewer_required(f):
    @wraps(f)
    def inner(*args, **kwargs):
        if current_user.role_viewer():
            return f(*args, **kwargs)
        abort(403)

    return inner


# ################################### data provider functions #########################################################


@web.route("/ajax/emailstat")
@user_login_required
def get_email_status_json():
    tasks = WorkerThread.get_instance().tasks
    return jsonify(render_task_status(tasks))


@web.route("/ajax/bookmark/<int:book_id>/<book_format>", methods=['POST'])
@user_login_required
def set_bookmark(book_id, book_format):
    bookmark_key = request.form["bookmark"]
    ub.session.query(ub.Bookmark).filter(and_(ub.Bookmark.user_id == int(current_user.id),
                                              ub.Bookmark.book_id == book_id,
                                              ub.Bookmark.format == book_format)).delete()
    if not bookmark_key:
        ub.session_commit()
        return "", 204

    l_bookmark = ub.Bookmark(user_id=current_user.id,
                             book_id=book_id,
                             format=book_format,
                             bookmark_key=bookmark_key)
    ub.session.merge(l_bookmark)
    ub.session_commit("Bookmark for user {} in book {} created".format(current_user.id, book_id))
    return "", 201


@web.route("/ajax/progress/<int:book_id>/<book_format>", methods=['POST'])
@user_login_required
def set_reading_progress(book_id, book_format):
    try:
        percent = max(0.0, min(100.0, float(request.form["percent"])))
    except (KeyError, ValueError):
        return "", 400
    existing = ub.session.query(ub.ReadingProgress).filter(and_(ub.ReadingProgress.user_id == int(current_user.id),
                                                                 ub.ReadingProgress.book_id == book_id,
                                                                 ub.ReadingProgress.format == book_format)).first()
    if existing:
        existing.percent = percent
        ub.session.merge(existing)
    else:
        ub.session.merge(ub.ReadingProgress(user_id=current_user.id, book_id=book_id,
                                            format=book_format, percent=percent))
    ub.session_commit("Reading progress for user {} book {} set to {}%".format(current_user.id, book_id, percent))
    return "", 204


@web.route("/ajax/toggleread/<int:book_id>", methods=['POST'])
@user_login_required
def toggle_read(book_id):
    message = edit_book_read_status(book_id)
    if message:
        return message, 400
    else:
        return message


@web.route("/ajax/togglearchived/<int:book_id>", methods=['POST'])
@user_login_required
def toggle_archived(book_id):
    change_archived_books(book_id, message="Book {} archive bit toggled".format(book_id))
    # Remove book from syncd books list to force resync (?)
    remove_synced_book(book_id)
    return ""


@web.route("/ajax/view", methods=["POST"])
@login_required_if_no_ano
def update_view():
    to_save = request.get_json()
    try:
        for element in to_save:
            for param in to_save[element]:
                current_user.set_view_property(element, param, to_save[element][param])
    except Exception as ex:
        log.error("Could not save view_settings: %r %r: %e", request, to_save, ex)
        return "Invalid request", 400
    return "1", 200


# ################################### Typeahead ##################################################################


@web.route("/get_languages_json", methods=['GET'])
@login_required_if_no_ano
def get_languages_json():
    query = (request.args.get('q') or '').lower()
    language_names = isoLanguages.get_language_names(get_locale())
    entries_start = [s for key, s in language_names.items() if s.lower().startswith(query.lower())]
    if len(entries_start) < 5:
        entries = [s for key, s in language_names.items() if query in s.lower()]
        entries_start.extend(entries[0:(5 - len(entries_start))])
        entries_start = list(set(entries_start))
    json_dumps = json.dumps([dict(name=r) for r in entries_start[0:5]])
    return json_dumps



def generate_char_list(entries): # data_colum, db_link):
    char_list = list()
    for entry in entries:
        upper_char = entry[0].name[0].upper()
        if upper_char not in char_list:
            char_list.append(upper_char)
    return char_list


def query_char_list(data_colum, db_link):
    results = (calibre_db.session.query(func.upper(func.substr(data_colum, 1, 1)).label('char'))
            .join(db_link).join(db.Books).filter(calibre_db.common_filters())
            .group_by(func.upper(func.substr(data_colum, 1, 1))).all())
    return results


def _per_book(aggregate, *where):
    """A per-book value from a linked table (lowest tag name, rating...),
    for ordering the books query by it."""
    return select(aggregate).where(*where).correlate(db.Books).scalar_subquery()


def _column_sort(sort_param):
    """Sorts for the list view's column headers. Books without a value come
    last in both directions; ties go by title."""
    keys = {
        'series': lambda: db.Series.name,
        'rating': lambda: _per_book(func.max(db.Ratings.rating),
                                    db.Ratings.id == db.books_ratings_link.c.rating,
                                    db.books_ratings_link.c.book == db.Books.id),
        'format': lambda: _per_book(func.min(db.Data.format), db.Data.book == db.Books.id),
        'size': lambda: _per_book(func.sum(db.Data.uncompressed_size), db.Data.book == db.Books.id),
        'publisher': lambda: _per_book(func.min(db.Publishers.name),
                                       db.Publishers.id == db.books_publishers_link.c.publisher,
                                       db.books_publishers_link.c.book == db.Books.id),
        'language': lambda: _per_book(func.min(db.Languages.lang_code),
                                      db.Languages.id == db.books_languages_link.c.lang_code,
                                      db.books_languages_link.c.book == db.Books.id),
        'tags': lambda: _per_book(func.min(db.Tags.name),
                                  db.Tags.id == db.books_tags_link.c.tag,
                                  db.books_tags_link.c.book == db.Books.id),
    }
    for key, value in keys.items():
        for suffix, descending in (('az', False), ('za', True), ('asc', False), ('desc', True)):
            if sort_param == key + suffix:
                col = value()
                order = [col.desc().nullslast() if descending else col.asc().nullslast()]
                if key == 'series':
                    order.append(db.Books.series_index.desc() if descending else db.Books.series_index)
                return order + [db.Books.sort]
    return None


def get_sort_function(sort_param, data, default='new', progress_col=None):
    order = [db.Books.timestamp.desc()]
    if sort_param == 'stored':
        sort_param = current_user.get_view_property(data, 'stored')
    else:
        current_user.set_view_property(data, 'stored', sort_param)
    if sort_param is None:
        sort_param = 'new' if default == 'recent' and config.config_read_column else default
    if sort_param == 'pubnew':
        order = [db.Books.pubdate.desc()]
    if sort_param == 'pubold':
        order = [db.Books.pubdate]
    if sort_param == 'abc':
        order = [db.Books.sort]
    if sort_param == 'zyx':
        order = [db.Books.sort.desc()]
    if sort_param == 'new':
        order = [db.Books.timestamp.desc()]
    if sort_param == 'old':
        order = [db.Books.timestamp]
    if sort_param == 'authaz':
        order = [db.Books.author_sort.asc(), db.Series.name, db.Books.series_index]
    if sort_param == 'authza':
        order = [db.Books.author_sort.desc(), db.Series.name.desc(), db.Books.series_index.desc()]
    if sort_param == 'seriesasc':
        order = [db.Books.series_index.asc()]
    if sort_param == 'seriesdesc':
        order = [db.Books.series_index.desc()]
    if sort_param == 'hotdesc':
        order = [func.count(ub.Downloads.book_id).desc()]
    if sort_param == 'hotasc':
        order = [func.count(ub.Downloads.book_id).asc()]
    if sort_param == 'recent' and not config.config_read_column:
        # Most recently read or played first. Books never opened have no
        # time (NULL, which sorts last when descending) and follow, newest
        # added first.
        order = [ub.ReadBook.last_time_started_reading.desc(), db.Books.timestamp.desc()]
    if sort_param == 'recentasc' and not config.config_read_column:
        # Read or played longest ago first. Never-opened books stay at the
        # end here too (like the Progress sorts), rather than burying the
        # books read long ago under everything never touched.
        order = [ub.ReadBook.last_time_started_reading.is_(None),
                 ub.ReadBook.last_time_started_reading.asc(), db.Books.timestamp.desc()]
    progress_col = ub.ReadingProgress.percent if progress_col is None else progress_col
    if sort_param == 'progdesc':
        order = [progress_col.desc().nullslast()]
    if sort_param == 'progasc':
        order = [progress_col.asc().nullslast()]
    column_order = _column_sort(sort_param)
    if column_order:
        order = column_order
    return order, sort_param


@web.route('/newest/<sort_param>', defaults={'page': 1})
@web.route('/newest/<sort_param>/', defaults={'page': 1})
@web.route('/newest/<sort_param>/<int:page>')
@login_required_if_no_ano
def books_list(sort_param, page):
    order = get_sort_function(sort_param, "newest")
    entries, random, pagination = calibre_db.fill_indexpage(page, 0, db.Books, True, order[0],
                                                            True, config.config_read_column,
                                                            db.books_series_link,
                                                            db.Books.id == db.books_series_link.c.book,
                                                            db.Series)
    return render_title_template('index.html', random=random, entries=entries, pagination=pagination,
                                 title=_("Books"), page="newest", order=order[1])


# --- Installable web app (PWA) ---
# The manifest and service worker are served by routes (not as plain static
# files) so their URLs and scope follow a reverse-proxy prefix, and so the
# service worker can control the whole site.

@web.route("/manifest.webmanifest")
def web_manifest():
    icon = lambda name, size: {
        "src": url_for('static', filename='img/pwa/' + name),
        "sizes": "{0}x{0}".format(size), "type": "image/png",
    }
    # The installed app's system bars (status bar, and on Android the
    # gesture/navigation bar area) take these colors, so use the signed-in
    # user's saved theme: its dark variant in dark mode, else the light one.
    theme_color = "#F94C4C"
    try:
        saved = (current_user.view_settings or {}).get('theme') if current_user.is_authenticated else None
        if isinstance(saved, dict):
            key = 'primaryDark' if saved.get('mode') == 'dark' else 'primaryLight'
            value = saved.get(key) or ''
            if re.match(r'^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$', value):
                theme_color = value
    except Exception:
        pass
    manifest = {
        "name": "Bookbag",
        "short_name": "Bookbag",
        "description": _("Your library of books and audiobooks"),
        "id": url_for('web.books'),
        "start_url": url_for('web.books'),
        "scope": url_for('web.books').rsplit('/books', 1)[0] + '/',
        "display": "standalone",
        "background_color": theme_color,
        "theme_color": theme_color,
        "icons": [
            icon('icon-192.png', 192),
            icon('icon-512.png', 512),
            dict(icon('icon-512.png', 512), purpose="maskable"),
        ],
    }
    response = make_response(json.dumps(manifest))
    response.headers["Content-Type"] = "application/manifest+json"
    response.headers["Cache-Control"] = "no-cache"
    return response


@web.route("/service-worker.js")
def service_worker():
    response = make_response(send_from_directory(os.path.join(constants.STATIC_DIR, "js"), "service-worker.js"))
    response.headers["Content-Type"] = "application/javascript"
    # Always re-check for a new worker; it may control the whole site.
    response.headers["Cache-Control"] = "no-cache"
    return response


@web.route("/explore")
@login_required_if_no_ano
def explore():
    return render_title_template('discover.html', rows=build_discover_rows(),
                                 spotlight=build_spotlight(),
                                 title=_("Explore"), page="discover")


def build_spotlight():
    ids = [r.id for r in calibre_db.session.query(db.Books.id)
           .filter(calibre_db.common_filters())
           .order_by(db.Books.id).all()]
    if not ids:
        return []
    year, week, _wd = datetime.now().isocalendar()
    rng = random.Random("spotlight-{}-{}".format(year, week))
    chosen_ids = rng.sample(ids, min(4, len(ids)))

    query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
    entries = (query.filter(db.Books.id.in_(chosen_ids))
               .filter(calibre_db.common_filters())
               .all())
    entries.sort(key=lambda e: chosen_ids.index(e.Books.id))
    return calibre_db.order_authors(entries, True, True)


def build_discover_rows():
    rows = list()

    def add_row(key, title, entries, see_all_url=None):
        if entries:
            entries = calibre_db.order_authors(entries, True, True)
            rows.append({"key": key, "title": title, "entries": entries, "see_all_url": see_all_url})

    read_tracking = not config.config_read_column

    already_read_ids = set()
    if read_tracking:
        already_read_ids = {r.book_id for r in ub.session.query(ub.ReadingProgress.book_id)
                             .filter(ub.ReadingProgress.user_id == int(current_user.id))
                             .group_by(ub.ReadingProgress.book_id)
                             .having(func.max(ub.ReadingProgress.percent) > 95)}

    # Continue Reading — books with tracked reading progress that aren't essentially finished yet
    if read_tracking:
        progress = (ub.session.query(ub.ReadingProgress.book_id,
                                      func.max(ub.ReadingProgress.percent).label('percent'),
                                      func.max(ub.ReadingProgress.last_modified).label('last_modified'))
                    .filter(ub.ReadingProgress.user_id == int(current_user.id))
                    .group_by(ub.ReadingProgress.book_id)
                    .having(and_(func.max(ub.ReadingProgress.percent) > 0,
                                 func.max(ub.ReadingProgress.percent) < 95))
                    .subquery())
        query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
        entries = (query.join(progress, progress.c.book_id == db.Books.id)
                   .add_columns(progress.c.percent)
                   .filter(calibre_db.common_filters())
                   .order_by(progress.c.last_modified.desc())
                   .limit(3).all())
        for entry in entries:
            entry.Books.read_percent = round(entry.percent)
        add_row("continue_reading", _("Continue Reading"), entries)

    # Unfinished Series
    if read_tracking:
        read_case = case((ub.ReadBook.read_status.in_(
            [ub.ReadBook.STATUS_FINISHED, ub.ReadBook.STATUS_IN_PROGRESS]), 1), else_=0)
        series_progress = (calibre_db.session.query(
                                db.Series.id, db.Series.name,
                                func.max(ub.ReadBook.last_modified).label('last_touched'))
                            .join(db.books_series_link, db.Series.id == db.books_series_link.c.series)
                            .join(db.Books, db.Books.id == db.books_series_link.c.book)
                            .outerjoin(ub.ReadBook, and_(ub.ReadBook.book_id == db.Books.id,
                                                          ub.ReadBook.user_id == int(current_user.id)))
                            .filter(calibre_db.common_filters())
                            .group_by(db.Series.id)
                            .having(and_(func.sum(read_case) > 0,
                                         func.sum(read_case) < func.count(db.Books.id.distinct())))
                            .order_by(func.max(ub.ReadBook.last_modified).desc())
                            .first())
        if series_progress:
            query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
            entries = (query.filter(db.Books.series.any(db.Series.id == series_progress.id))
                       .filter(~db.Books.id.in_(already_read_ids))
                       .filter(calibre_db.common_filters())
                       .order_by(db.Books.series_index)
                       .limit(10).all())
            add_row("unfinished_series",
                    _("Continue the %(series)s series", series=series_progress.name),
                    entries,
                    url_for('web.books', series=series_progress.id))

    # Because You Read {Title} — score other books by how many tags, the series, and
    # the author they share with the most recently finished book, highest score first
    if read_tracking:
        last_finished = (ub.session.query(ub.ReadingProgress.book_id,
                                           func.max(ub.ReadingProgress.last_modified).label('last_modified'))
                          .filter(ub.ReadingProgress.user_id == int(current_user.id))
                          .group_by(ub.ReadingProgress.book_id)
                          .having(func.max(ub.ReadingProgress.percent) > 95)
                          .order_by(func.max(ub.ReadingProgress.last_modified).desc())
                          .first())
        ref_book = calibre_db.get_filtered_book(last_finished.book_id) if last_finished else None
        if ref_book:
            ref_tag_ids = [t.id for t in ref_book.tags]
            ref_series_ids = [s.id for s in ref_book.series]
            ref_author_ids = [a.id for a in ref_book.authors]

            tag_score = (calibre_db.session.query(db.books_tags_link.c.book,
                                                   func.count(db.books_tags_link.c.tag).label('score'))
                         .filter(db.books_tags_link.c.tag.in_(ref_tag_ids))
                         .group_by(db.books_tags_link.c.book).subquery()) if ref_tag_ids else None
            series_score = (calibre_db.session.query(db.books_series_link.c.book,
                                                      func.count(db.books_series_link.c.series).label('score'))
                            .filter(db.books_series_link.c.series.in_(ref_series_ids))
                            .group_by(db.books_series_link.c.book).subquery()) if ref_series_ids else None
            author_score = (calibre_db.session.query(db.books_authors_link.c.book,
                                                      func.count(db.books_authors_link.c.author).label('score'))
                            .filter(db.books_authors_link.c.author.in_(ref_author_ids))
                            .group_by(db.books_authors_link.c.book).subquery()) if ref_author_ids else None
        else:
            tag_score = series_score = author_score = None

        if ref_book and (tag_score is not None or series_score is not None or author_score is not None):
            total_score = coalesce(tag_score.c.score, 0) if tag_score is not None else 0
            total_score += coalesce(series_score.c.score, 0) if series_score is not None else 0
            total_score += coalesce(author_score.c.score, 0) if author_score is not None else 0

            query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
            query = query.filter(~db.Books.id.in_(already_read_ids))
            if tag_score is not None:
                query = query.outerjoin(tag_score, tag_score.c.book == db.Books.id)
            if series_score is not None:
                query = query.outerjoin(series_score, series_score.c.book == db.Books.id)
            if author_score is not None:
                query = query.outerjoin(author_score, author_score.c.book == db.Books.id)
            entries = (query.filter(calibre_db.common_filters())
                       .filter(total_score > 0)
                       .order_by(total_score.desc(), db.Books.timestamp.desc())
                       .limit(8).all())
            add_row("because_you_read",
                    _("Because you read %(title)s", title=ref_book.title),
                    entries)

    # Highly Rated
    query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
    entries = (query.filter(db.Books.ratings.any(db.Ratings.rating > 9))
               .filter(calibre_db.common_filters())
               .order_by(func.random())
               .limit(10).all())
    add_row("highly_rated", _("Highly Rated"), entries,
            url_for('web.books', rating=5))

    # Recently Added
    query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
    entries = (query.filter(calibre_db.common_filters())
               .order_by(db.Books.timestamp.desc())
               .limit(10).all())
    add_row("recently_added", _("Recently Added"), entries, url_for('web.books'))

    # Top Genres
    top_tags = (calibre_db.session.query(db.Tags.id, db.Tags.name, func.count(db.Books.id).label('cnt'))
                .join(db.books_tags_link, db.Tags.id == db.books_tags_link.c.tag)
                .join(db.Books, db.Books.id == db.books_tags_link.c.book)
                .filter(calibre_db.common_filters())
                .group_by(db.Tags.id)
                .having(func.count(db.Books.id) >= 3)
                .order_by(func.count(db.Books.id).desc())
                .limit(5).all())
    for tag in top_tags:
        query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
        entries = (query.filter(db.Books.tags.any(db.Tags.id == tag.id))
                   .filter(calibre_db.common_filters())
                   .order_by(db.Books.timestamp.desc())
                   .limit(10).all())
        add_row("tag_{}".format(tag.id), tag.name, entries,
                url_for('web.books', tags=tag.id))

    # Hidden Gems
    query = calibre_db.generate_linked_query(config.config_read_column, db.Books)
    entries = (query.filter(calibre_db.common_filters())
               .order_by(func.random())
               .limit(10).all())
    add_row("hidden_gems", _("Hidden Gems"), entries)

    return rows


def render_read_books(page, are_read):
    if not config.config_read_column:
        if are_read:
            db_filter = and_(ub.ReadBook.user_id == int(current_user.id),
                             ub.ReadBook.read_status == ub.ReadBook.STATUS_FINISHED)
        else:
            db_filter = coalesce(ub.ReadBook.read_status, 0) != ub.ReadBook.STATUS_FINISHED
    else:
        try:
            if are_read:
                db_filter = db.cc_classes[config.config_read_column].value == True
            else:
                db_filter = coalesce(db.cc_classes[config.config_read_column].value, False) != True
        except (KeyError, AttributeError, IndexError):
            log.error("Custom Column No.{} does not exist in calibre database".format(config.config_read_column))
            return []  # ToDo: Handle error Case for opds

    entries, random, pagination = calibre_db.fill_indexpage(page, 0,
                                                            db.Books,
                                                            db_filter,
                                                            [],
                                                            True, config.config_read_column,
                                                            db.books_series_link,
                                                            db.Books.id == db.books_series_link.c.book,
                                                            db.Series)

    return entries, pagination


# ################################### View Books list ##################################################################


@web.route("/")
@login_required_if_no_ano
def index():
    return redirect(url_for('web.books'))


def _parse_ids(param):
    if not param:
        return []
    try:
        return [int(x) for x in param.split(',') if x.strip()]
    except ValueError:
        return []

@web.route("/books", defaults={'page': 1})
@web.route('/books/page/<int:page>')
@login_required_if_no_ano
def books(page):
    page = int(request.args.get('page', page))
    tag_ids = _parse_ids(request.args.get('tags'))
    author_ids = _parse_ids(request.args.get('author'))
    series_ids = _parse_ids(request.args.get('series'))
    publisher_ids = _parse_ids(request.args.get('publishers'))
    lang_param = request.args.get('languages')
    rating_vals = _parse_ids(request.args.get('rating'))
    pubdate_vals = _parse_ids(request.args.get('pubdate'))
    shelf_ids = _parse_ids(request.args.get('shelf'))
    progress_param = request.args.get('progress')
    progress_vals = [v.strip() for v in progress_param.split(',') if v.strip()] if progress_param else []
    booktype_param = request.args.get('booktype')
    booktype_vals = [v.strip() for v in booktype_param.split(',')
                     if v.strip() in ('text', 'audio')] if booktype_param else []
    query = request.args.get('query', '').strip()
    # The user's progress per book: the furthest of its formats, so an
    # audiobook's listening progress counts like a book's reading progress.
    progress_sq = (select(ub.ReadingProgress.book_id.label('book_id'),
                          func.max(ub.ReadingProgress.percent).label('percent'))
                   .where(ub.ReadingProgress.user_id == int(current_user.id))
                   .group_by(ub.ReadingProgress.book_id)
                   .subquery())
    filters = []
    if shelf_ids:
        shelf_book_ids = [link.book_id for link in
                          ub.session.query(ub.BookShelf.book_id).filter(ub.BookShelf.shelf.in_(shelf_ids)).all()]
        if shelf_book_ids:
            filters.append(db.Books.id.in_(shelf_book_ids))
        else:
            filters.append(db.Books.id == -1)
    if query:
        search_result = calibre_db.search_query(query, config,
                                                db.books_series_link,
                                                db.Books.id == db.books_series_link.c.book,
                                                db.Series)
        search_ids = [r.Books.id for r in search_result.all()]
        filters.append(db.Books.id.in_(search_ids)) if search_ids else filters.append(db.Books.id == -1)
    if tag_ids:
        filters.append(db.Books.tags.any(db.Tags.id.in_(tag_ids)))
    if author_ids:
        filters.append(db.Books.authors.any(db.Authors.id.in_(author_ids)))
    if series_ids:
        filters.append(db.Books.series.any(db.Series.id.in_(series_ids)))
    if publisher_ids:
        filters.append(db.Books.publishers.any(db.Publishers.id.in_(publisher_ids)))
    if lang_param:
        codes = [c.strip() for c in lang_param.split(',') if c.strip()]
        if codes:
            filters.append(db.Books.languages.any(db.Languages.lang_code.in_(codes)))
    if rating_vals:
        rating_ids = [val * 2 for val in rating_vals]
        filters.append(db.Books.ratings.any(db.Ratings.rating.in_(rating_ids)))
    if pubdate_vals:
        year = datetime.now().year
        pub_year = func.cast(func.strftime('%Y', db.Books.pubdate), Integer)
        conditions = []
        if 2 in pubdate_vals:
            conditions.append(pub_year >= year - 2)
        if 5 in pubdate_vals:
            conditions.append(and_(pub_year < year - 2, pub_year >= year - 5))
        if 10 in pubdate_vals:
            conditions.append(and_(pub_year < year - 5, pub_year >= year - 10))
        if 20 in pubdate_vals:
            conditions.append(and_(pub_year < year - 10, pub_year >= year - 20))
        if 999 in pubdate_vals:
            conditions.append(pub_year < year - 20)
        if conditions:
            filters.append(or_(*conditions))
    if progress_vals:
        conditions = []
        if 'unstarted' in progress_vals:
            conditions.append(progress_sq.c.percent.is_(None))
        if 'inprogress' in progress_vals:
            conditions.append(and_(progress_sq.c.percent > 0, progress_sq.c.percent < 99))
        if 'finished' in progress_vals:
            conditions.append(progress_sq.c.percent >= 99)
        if conditions:
            filters.append(or_(*conditions))
    if booktype_vals and len(booktype_vals) < 2:
        # Book type: an audiobook has at least one audio file, a text book
        # at least one other file. A book with both counts as either; both
        # options together don't narrow anything.
        audio_formats = [ext.upper() for ext in constants.EXTENSIONS_AUDIO]
        if booktype_vals[0] == 'audio':
            filters.append(db.Books.data.any(db.Data.format.in_(audio_formats)))
        else:
            filters.append(db.Books.data.any(db.Data.format.notin_(audio_formats)))
    sort_param = (request.args.get('sort') or 'stored').lower()
    order = get_sort_function(sort_param, "newest", default='recent', progress_col=progress_sq.c.percent)
    db_filter = and_(*filters) if filters else True
    filter_params = {k: v for k, v in request.args.items() if k != 'page'}
    filter_qs = '&'.join('{}={}'.format(k, v) for k, v in filter_params.items())
    entries, randm, pagination = calibre_db.fill_indexpage(page, 0, db.Books, db_filter, order[0],
                                                           True, config.config_read_column,
                                                           db.books_series_link,
                                                           db.Books.id == db.books_series_link.c.book,
                                                           db.Series,
                                                           progress_sq,
                                                           db.Books.id == progress_sq.c.book_id)
    # Per-book extras for this page: progress (any format, as above), when
    # it was last read or played, and language names (list view columns).
    progress = {}
    last_read = {}
    book_ids_on_page = [e.Books.id for e in entries]
    if current_user.is_authenticated and book_ids_on_page:
        progress_rows = (ub.session.query(ub.ReadingProgress.book_id, func.max(ub.ReadingProgress.percent))
                         .filter(ub.ReadingProgress.user_id == int(current_user.id),
                                 ub.ReadingProgress.book_id.in_(book_ids_on_page))
                         .group_by(ub.ReadingProgress.book_id).all())
        progress = {book_id: percent for book_id, percent in progress_rows}
        read_rows = (ub.session.query(ub.ReadBook.book_id, ub.ReadBook.last_time_started_reading)
                     .filter(ub.ReadBook.user_id == int(current_user.id),
                             ub.ReadBook.book_id.in_(book_ids_on_page),
                             ub.ReadBook.last_time_started_reading.isnot(None)).all())
        last_read = {book_id: when for book_id, when in read_rows}
    # Shelves each book is on (the phone list view shows them under the title).
    book_shelves = {}
    if current_user.is_authenticated and book_ids_on_page:
        shelf_rows = (ub.session.query(ub.BookShelf.book_id, ub.Shelf.name)
                      .join(ub.Shelf, ub.Shelf.id == ub.BookShelf.shelf)
                      .filter(ub.BookShelf.book_id.in_(book_ids_on_page),
                              or_(ub.Shelf.user_id == int(current_user.id), ub.Shelf.is_public == 1))
                      .order_by(ub.Shelf.name).all())
        for book_id, shelf_name in shelf_rows:
            book_shelves.setdefault(book_id, []).append(shelf_name)
    language_names = {}
    for e in entries:
        for lang in e.Books.languages:
            if lang.lang_code not in language_names:
                language_names[lang.lang_code] = isoLanguages.get_language_name(get_locale(), lang.lang_code)
    title = _("Books")
    active_dims = sum(bool(x) for x in (author_ids, series_ids, tag_ids, publisher_ids, lang_param,
                                        rating_vals, pubdate_vals, shelf_ids, progress_vals, booktype_vals,
                                        query))
    if active_dims == 1:
        if len(author_ids) == 1:
            author = calibre_db.session.query(db.Authors).filter(db.Authors.id == author_ids[0]).first()
            if author:
                title = _("Author: %(name)s", name=author.name.replace('|', ','))
        elif len(series_ids) == 1:
            series_obj = calibre_db.session.query(db.Series).filter(db.Series.id == series_ids[0]).first()
            if series_obj:
                title = _("Series: %(serie)s", serie=series_obj.name)
        elif len(tag_ids) == 1:
            tag_obj = calibre_db.session.query(db.Tags).filter(db.Tags.id == tag_ids[0]).first()
            if tag_obj:
                title = _("Category: %(name)s", name=tag_obj.name)
        elif len(publisher_ids) == 1:
            publisher_obj = calibre_db.session.query(db.Publishers).filter(
                db.Publishers.id == publisher_ids[0]).first()
            if publisher_obj:
                title = _("Publisher: %(name)s", name=publisher_obj.name)
        elif lang_param and len([c for c in lang_param.split(',') if c.strip()]) == 1:
            lang_name = isoLanguages.get_language_name(get_locale(), lang_param.strip())
            title = _("Language: %(name)s", name=lang_name)
        elif len(rating_vals) == 1:
            title = _("Top Rated Books") if rating_vals[0] == 5 else _("%(stars)s Star Books", stars=rating_vals[0])
        elif len(pubdate_vals) == 1:
            pubdate_labels = {2: _("Last 2 Years"), 5: _("2–5 Years Ago"), 10: _("5–10 Years Ago"),
                              20: _("10–20 Years Ago"), 999: _("20+ Years Ago")}
            title = pubdate_labels.get(pubdate_vals[0], title)
        elif len(shelf_ids) == 1:
            shelf_obj = ub.session.query(ub.Shelf).filter(ub.Shelf.id == shelf_ids[0]).first()
            if shelf_obj:
                title = _("Shelf: %(name)s", name=shelf_obj.name)
        elif len(progress_vals) == 1:
            progress_labels = {'unstarted': _("Not Started"), 'inprogress': _("In Progress"),
                               'finished': _("Finished")}
            title = progress_labels.get(progress_vals[0], title)
        elif len(booktype_vals) == 1:
            title = _("Audiobooks") if booktype_vals[0] == 'audio' else _("Text Books")
        elif query:
            title = _("Search: %(term)s", term=query)
    library_total = calibre_db.session.query(db.Books).filter(calibre_db.common_filters()).count()
    return render_title_template('index.html', random=randm, entries=entries, pagination=pagination,
                                 title=title, page="newest", order=order[1], filter_qs=filter_qs,
                                 library_total=library_total,
                                 # Single applied filter: its name, shown next to the count (same
                                 # text as the page title, e.g. "Author: Le Guin").
                                 filter_label=title if active_dims == 1 and title != _("Books") else '',
                                 filters_active=active_dims > 0,
                                 progress=progress, last_read=last_read, language_names=language_names,
                                 book_shelves=book_shelves)

# ################################### Download/Send ##################################################################


@web.route("/cover/<int:book_id>")
@web.route("/cover/<int:book_id>/<string:resolution>")
@login_required_if_no_ano
def get_cover(book_id, resolution=None):
    resolutions = {
        'og': constants.COVER_THUMBNAIL_ORIGINAL,
        'sm': constants.COVER_THUMBNAIL_SMALL,
        'md': constants.COVER_THUMBNAIL_MEDIUM,
        'lg': constants.COVER_THUMBNAIL_LARGE,
    }
    cover_resolution = resolutions.get(resolution, None)
    response = make_response(get_book_cover(book_id, cover_resolution))
    # Cover URLs carry the book's last-modified stamp (?c=...), so a changed
    # cover is a different URL: the browser can keep a given one for good
    # instead of re-asking the server about every cover on every visit.
    if request.args.get('c') and response.status_code == 200:
        response.cache_control.private = True
        response.cache_control.max_age = 31536000
        response.cache_control.immutable = True
        response.cache_control.no_cache = None
    return response


@web.route("/series_cover/<int:series_id>")
@web.route("/series_cover/<int:series_id>/<string:resolution>")
@login_required_if_no_ano
def get_series_cover(series_id, resolution=None):
    resolutions = {
        'og': constants.COVER_THUMBNAIL_ORIGINAL,
        'sm': constants.COVER_THUMBNAIL_SMALL,
        'md': constants.COVER_THUMBNAIL_MEDIUM,
        'lg': constants.COVER_THUMBNAIL_LARGE,
    }
    cover_resolution = resolutions.get(resolution, None)
    return get_series_cover_thumbnail(series_id, cover_resolution)



@web.route("/robots.txt")
def get_robots():
    try:
        return send_from_directory(constants.STATIC_DIR, "robots.txt")
    except PermissionError:
        log.error("No permission to access robots.txt file.")
        abort(403)


@web.route("/show/<int:book_id>/<book_format>", defaults={'anyname': 'None'})
@web.route("/show/<int:book_id>/<book_format>/<anyname>")
@login_required_if_no_ano
@viewer_required
def serve_book(book_id, book_format, anyname):
    book_format = book_format.split(".")[0]
    book = calibre_db.get_book(book_id)
    data = calibre_db.get_book_format(book_id, book_format.upper())
    if not data:
        return "File not in Database"
    range_header = request.headers.get('Range', None)
    if not range_header:
        log.info('Serving book: \'%s\' to %s - %s', data.name, current_user.name,
                 request.headers.get('X-Forwarded-For', request.remote_addr))
    if config.config_use_google_drive:
        try:
            headers = Headers()
            headers["Content-Type"] = mimetypes.types_map.get('.' + book_format, "application/octet-stream")
            if not range_header:                
                headers['Accept-Ranges'] = 'bytes'
            df = getFileFromEbooksFolder(book.path, data.name + "." + book_format)
            return do_gdrive_download(df, headers, (book_format.upper() == 'TXT'))
        except AttributeError as ex:
            log.error_or_exception(ex)
            return "File Not Found"
    else:
        if book_format.upper() == 'TXT':
            try:
                rawdata = open(os.path.join(config.get_book_path(), book.path, data.name + "." + book_format),
                               "rb").read()
                result = chardet.detect(rawdata)
                try:
                    text_data = rawdata.decode(result['encoding']).encode('utf-8')
                except UnicodeDecodeError as e:
                    log.error("Encoding error in text file {}: {}".format(book.id, e))
                    if "surrogate" in e.reason:
                        text_data = rawdata.decode(result['encoding'], 'surrogatepass').encode('utf-8', 'surrogatepass')
                    else:
                        text_data = rawdata.decode(result['encoding'], 'ignore').encode('utf-8', 'ignore')
                return make_response(text_data)
            except FileNotFoundError:
                log.error("File Not Found")
                return "File Not Found"
        # enable byte range read of pdf
        book_dir = os.path.join(config.get_book_path(), book.path)
        book_file = data.name + "." + book_format
        if not os.path.isfile(os.path.join(book_dir, book_file)):
            book_file = data.name + "." + book_format.lower()
        if not os.path.isfile(os.path.join(book_dir, book_file)):
            book_file = data.name + "." + book_format.upper()
        response = make_response(send_from_directory(book_dir, book_file))
        if not range_header:
            response.headers['Accept-Ranges'] = 'bytes'
        return response


@web.route("/download/<int:book_id>/<book_format>", defaults={'anyname': 'None'})
@web.route("/download/<int:book_id>/<book_format>/<anyname>")
@login_required_if_no_ano
@download_required
def download_link(book_id, book_format, anyname):
    if "kindle" in request.headers.get('User-Agent').lower():
        client = "kindle"
    elif "Kobo" in request.headers.get('User-Agent').lower():
        client = "kobo"
    else:
        client = ""
    return get_download_link(book_id, book_format, client)


@web.route('/send/<int:book_id>/<book_format>/<int:convert>', methods=["POST"])
@login_required_if_no_ano
@download_required
def send_to_ereader(book_id, book_format, convert):
    if not config.get_mail_enabled():
        return make_response(jsonify(type="danger", message=_("Please configure the SMTP mail settings first...")))
    elif current_user.kindle_mail:
        result = send_mail(book_id, book_format, convert, current_user.kindle_mail, config.get_book_path(),
                           current_user.name)
        if result is None:
            ub.update_download(book_id, int(current_user.id))
            response = [{'type': "success", 'message': _("Success! Book queued for sending to %(eReadermail)s",
                                                       eReadermail=current_user.kindle_mail)}]
        else:
            response = [{'type': "danger", 'message': _("Oops! There was an error sending book: %(res)s", res=result)}]
    else:
        response = [{'type': "danger", 'message': _("Oops! Please update your profile with a valid eReader Email.")}]
    return make_response(jsonify(response))


# ################################### Login Logout ##################################################################

@web.route('/register', methods=['POST'])
@limiter.limit("40/day", key_func=get_remote_address)
@limiter.limit("3/minute", key_func=get_remote_address)
def register_post():
    if not config.config_public_reg:
        abort(404)
    to_save = request.form.to_dict()
    try:
        limiter.check()
    except RateLimitExceeded:
        return jsonify({'success': False, 'error': _("Please wait one minute before trying again.")})
    except (ConnectionError, Exception) as e:
        log.error("Connection error to limiter backend: %s", e)
        return jsonify({'success': False, 'error': _("Server error. Please try again later.")})
    if current_user is not None and current_user.is_authenticated:
        return jsonify({'success': False, 'error': _("You are already logged in.")})
    if not config.get_mail_enabled():
        return jsonify({'success': False, 'error': _("Email server is not configured, please contact your administrator.")})
    nickname = strip_whitespaces(to_save.get("email", "")) if config.config_register_email else to_save.get('name')
    if not nickname or not to_save.get("email"):
        return jsonify({'success': False, 'error': _("Please enter your email address.")})
    try:
        nickname = check_username(nickname)
        email = check_email(to_save.get("email", ""))
    except Exception as ex:
        return jsonify({'success': False, 'error': str(ex)})

    if not check_valid_domain(email):
        log.warning('Registering failed for user "{}" Email: {}'.format(nickname, to_save.get("email", "")))
        return jsonify({'success': False, 'error': _("This email domain is not allowed.")})

    content = ub.User()
    content.name = nickname
    content.email = email
    content.password = generate_password_hash(generate_random_password(32))  # Temporary unusable password
    content.role = config.config_default_role
    content.locale = config.config_default_locale
    content.sidebar_view = config.config_default_show
    content.allowed_tags = config.config_allowed_tags
    content.denied_tags = config.config_denied_tags
    content.allowed_column_value = config.config_allowed_column_value
    content.denied_column_value = config.config_denied_column_value
    try:
        ub.session.add(content)
        ub.session.commit()
        if feature_support['oauth']:
            register_user_with_oauth(content)
    except Exception:
        ub.session.rollback()
        return jsonify({'success': False, 'error': _("An error occurred. Please try again later.")})

    ret, __ = send_registration_code(content.id)
    if ret != 1:
        return jsonify({'success': False, 'error': _("Failed to send verification code. Please try again.")})
    flask_session['register_user_id'] = content.id
    return jsonify({'success': True})


@web.route('/register/verify', methods=['POST'])
@limiter.limit("20/hour", key_func=get_remote_address)
def register_verify():
    user_id = flask_session.get('register_user_id')
    if not user_id:
        return jsonify({'success': False, 'error': _("Registration session expired. Please start over.")})
    code = request.form.get('code', '').strip()
    if not code:
        return jsonify({'success': False, 'error': _("Please enter the code.")})
    if not verify_reset_code(user_id, code):
        return jsonify({'success': False, 'error': _("Invalid or expired code.")})
    return jsonify({'success': True})


@web.route('/register/complete', methods=['POST'])
@limiter.limit("10/hour", key_func=get_remote_address)
def register_complete():
    user_id = flask_session.get('register_user_id')
    if not user_id:
        return jsonify({'success': False, 'error': _("Registration session expired. Please start over.")})
    code = request.form.get('code', '').strip()
    new_password = request.form.get('password', '')
    if not verify_reset_code(user_id, code):
        return jsonify({'success': False, 'error': _("Invalid or expired code.")})
    try:
        new_password = valid_password(new_password)
    except Exception as ex:
        return jsonify({'success': False, 'error': str(ex)})
    if not complete_password_reset(user_id, new_password):
        return jsonify({'success': False, 'error': _("An error occurred. Please try again.")})
    flask_session.pop('register_user_id', None)
    return jsonify({'success': True})


@web.route('/register/resend', methods=['POST'])
@limiter.limit("5/hour", key_func=get_remote_address)
def register_resend():
    user_id = flask_session.get('register_user_id')
    if not user_id:
        return jsonify({'success': False, 'error': _("Registration session expired. Please start over.")})
    ret, __ = send_registration_code(user_id)
    if ret != 1:
        return jsonify({'success': False, 'error': _("Failed to send verification code. Please try again.")})
    return jsonify({'success': True})


@web.route('/register', methods=['GET'])
def register():
    if not config.config_public_reg:
        abort(404)
    if current_user is not None and current_user.is_authenticated:
        return redirect(url_for('web.index'))
    if not config.get_mail_enabled():
        flash(_("Oops! Email server is not configured, please contact your administrator."), category="error")
        return render_title_template('register.html', oauth_check=oauth_check, title=_("Register"), page="register")
    if feature_support['oauth']:
        register_user_with_oauth()
    return render_title_template('register.html', oauth_check=oauth_check, title=_("Register"), page="register")


def handle_login_user(user, remember, message, category):
    login_user(user, remember=remember)
    flash(message, category=category)
    [limiter.limiter.storage.clear(k.key) for k in limiter.current_limits]
    return redirect(get_redirect_location(request.form.get('next', None), "web.index"))


def render_login(username=""):
    next_url = request.args.get('next', default=url_for("web.index"), type=str)
    if url_for("web.logout") == next_url:
        next_url = url_for("web.index")
    return render_title_template('login.html',
                                 title=_("Login"),
                                 next_url=next_url,
                                 username=username,
                                 oauth_check=oauth_check,
                                 mail=config.get_mail_enabled(), page="login")


@web.route('/login', methods=['GET'])
def login():
    if current_user is not None and current_user.is_authenticated:
        return redirect(url_for('web.index'))
    if config.config_login_type == constants.LOGIN_LDAP and not services.ldap:
        log.error(u"Cannot activate LDAP authentication")
        flash(_(u"Cannot activate LDAP authentication"), category="error")
    return render_login()


@web.route('/login', methods=['POST'])
@limiter.limit("40/day", key_func=lambda: strip_whitespaces(request.form.get('username', "")).lower())
@limiter.limit("3/minute", key_func=lambda: strip_whitespaces(request.form.get('username', "")).lower())
def login_post():
    form = request.form.to_dict()
    username = strip_whitespaces(form.get('username', "")).lower().replace("\n","").replace("\r","")
    try:
        limiter.check()
    except RateLimitExceeded:
        flash(_("Please wait one minute before next login"), category="error")
        return render_login(username)
    except (ConnectionError, Exception) as e:
        log.error("Connection error to limiter backend: %s", e)
        flash(_("Connection error to limiter backend, please contact your administrator"), category="error")
        return render_login(username)
    if current_user is not None and current_user.is_authenticated:
        return redirect(url_for('web.index'))
    if config.config_login_type == constants.LOGIN_LDAP and not services.ldap:
        log.error(u"Cannot activate LDAP authentication")
        flash(_(u"Cannot activate LDAP authentication"), category="error")
    user = ub.session.query(ub.User).filter(func.lower(ub.User.name) == username).first()
    remember_me = bool(form.get('remember_me'))
    if config.config_login_type == constants.LOGIN_LDAP and services.ldap and user and form['password'] != "":
        login_result, error = services.ldap.bind_user(username, form['password'])
        if login_result:
            log.debug(u"You are now logged in as: '{}'".format(user.name))
            return handle_login_user(user,
                                     remember_me,
                                     _(u"you are now logged in as: '%(nickname)s'", nickname=user.name),
                                     "success")
        elif login_result is None and user and check_password_hash(str(user.password), form['password']) \
                and user.name != "Guest":
            log.info("Local Fallback Login as: '{}'".format(user.name))
            return handle_login_user(user,
                                     remember_me,
                                     _(u"Fallback Login as: '%(nickname)s', "
                                       u"LDAP Server not reachable, or user not known", nickname=user.name),
                                     "warning")
        elif login_result is None:
            log.info(error)
            flash(_(u"Could not login: %(message)s", message=error), category="error")
        else:
            ip_address = request.headers.get('X-Forwarded-For', request.remote_addr)
            log.warning('LDAP Login failed for user "%s" IP-address: %s', username, ip_address)
            flash(_(u"Wrong Username or Password"), category="error")
    else:
        ip_address = request.headers.get('X-Forwarded-For', request.remote_addr)
        if user and check_password_hash(str(user.password), form['password']) and user.name != "Guest":
            config.config_is_initial = False
            log.debug(u"You are now logged in as: '{}'".format(user.name))
            return handle_login_user(user,
                                     remember_me,
                                     _(u"You are now logged in as: '%(nickname)s'", nickname=user.name),
                                     "success")
        else:
            log.warning('Login failed for user "{}" IP-address: {}'.format(username, ip_address))
            flash(_(u"Wrong Username or Password"), category="error")
    return render_login(username)


@web.route('/reset/request', methods=['POST'])
@limiter.limit("10/hour", key_func=get_remote_address)
def reset_request():
    form = request.form.to_dict()
    username = strip_whitespaces(form.get('username', '')).lower().replace("\n", "").replace("\r", "")
    if not username:
        return jsonify({'success': False, 'error': _("Please enter your email address.")})
    user = ub.session.query(ub.User).filter(
        or_(func.lower(ub.User.name) == username, func.lower(ub.User.email) == username)
    ).first()
    if not user or user.name == "Guest":
        # Don't reveal whether the user exists — add delay to match timing of real requests
        time.sleep(random.uniform(0.5, 1.5))
        return jsonify({'success': True})
    ret, __ = send_reset_code(user.id)
    if ret == 2:
        return jsonify({'success': False, 'error': _("Email server is not configured.")})
    if ret == 0:
        return jsonify({'success': False, 'error': _("An error occurred. Please try again.")})
    flask_session['reset_user_id'] = user.id
    return jsonify({'success': True})


@web.route('/reset/verify', methods=['POST'])
@limiter.limit("20/hour", key_func=get_remote_address)
def reset_verify():
    user_id = flask_session.get('reset_user_id')
    if not user_id:
        return jsonify({'success': False, 'error': _("Reset session expired. Please start over.")})
    code = request.form.get('code', '').strip()
    if not code:
        return jsonify({'success': False, 'error': _("Please enter the code.")})
    if not verify_reset_code(user_id, code):
        return jsonify({'success': False, 'error': _("Invalid or expired code.")})
    return jsonify({'success': True})


@web.route('/reset/complete', methods=['POST'])
@limiter.limit("10/hour", key_func=get_remote_address)
def reset_complete():
    user_id = flask_session.get('reset_user_id')
    if not user_id:
        return jsonify({'success': False, 'error': _("Reset session expired. Please start over.")})
    code = request.form.get('code', '').strip()
    new_password = request.form.get('password', '')
    if not verify_reset_code(user_id, code):
        return jsonify({'success': False, 'error': _("Invalid or expired code.")})
    try:
        new_password = valid_password(new_password)
    except Exception as ex:
        return jsonify({'success': False, 'error': str(ex)})
    if not complete_password_reset(user_id, new_password):
        return jsonify({'success': False, 'error': _("An error occurred. Please try again.")})
    flask_session.pop('reset_user_id', None)
    return jsonify({'success': True})


@web.route('/logout')
@user_login_required
def logout():
    if current_user is not None and current_user.is_authenticated:
        ub.delete_user_session(current_user.id, flask_session.get('_id', ""))
        logout_user()
        if feature_support['oauth'] and (config.config_login_type == 2 or config.config_login_type == 3):
            logout_oauth_user()
    log.debug("User logged out")
    if config.config_anonbrowse:
        location = get_redirect_location(request.args.get('next', None), "web.login")
    else:
        location = None
    if location:
        return redirect(location)
    else:
        return redirect(url_for('web.login'))


# ################################### Users own configuration #########################################################
def change_profile(kobo_support, local_oauth_check, oauth_status, translations, languages):
    to_save = request.form.to_dict()
    current_user.random_books = 0
    try:
        if current_user.role_passwd() or current_user.role_admin():
            if to_save.get("password", "") != "":
                current_user.password = generate_password_hash(valid_password(to_save.get("password")))
        if to_save.get("kindle_mail", current_user.kindle_mail) != current_user.kindle_mail:
            current_user.kindle_mail = valid_email(to_save.get("kindle_mail"))
        new_email = valid_email(to_save.get("email", current_user.email))
        if not new_email:
            raise Exception(_("Email can't be empty and has to be a valid Email"))
        if new_email != current_user.email:
            current_user.email = check_email(new_email)
        if current_user.role_admin():
            if to_save.get("name", current_user.name) != current_user.name:
                # Query username, if not existing, change
                current_user.name = check_username(to_save.get("name"))
        current_user.random_books = 1 if to_save.get("show_random") == "on" else 0
        current_user.default_language = to_save.get("default_language", "all")
        current_user.locale = to_save.get("locale", "en")
        # An unchecked checkbox isn't submitted at all, so only touch this
        # setting when the form actually rendered it (marked by the hidden
        # kobo_only_shelves_sync_field) — otherwise a form without the
        # toggle would switch it off on every save.
        if "kobo_only_shelves_sync_field" in to_save:
            old_state = current_user.kobo_only_shelves_sync
            # 1 -> 0: nothing has to be done
            # 0 -> 1: all synced books have to be added to archived books, + currently synced shelfs which
            # don't have to be synced have to be removed (added to Shelf archive)
            current_user.kobo_only_shelves_sync = int(to_save.get("kobo_only_shelves_sync") == "on") or 0
            if old_state == 0 and current_user.kobo_only_shelves_sync == 1:
                kobo_sync_status.update_on_sync_shelfs(current_user.id)

    except Exception as ex:
        # Drop whatever was already applied above (e.g. a new password when
        # the email then fails validation) so a later commit elsewhere can't
        # persist half of a rejected save.
        ub.session.rollback()
        flash(str(ex), category="error")
        return

    # user_edit.html no longer renders any "show<N>" sidebar-visibility
    # checkboxes, so to_save never contains them — rebuilding sidebar_view
    # from scratch on every save would silently zero it out for every user,
    # every time they save their profile, with no way to restore it from the
    # UI. Only rebuild it when the submitted form actually has at least one
    # of those fields (e.g. if that section of the UI comes back later);
    # otherwise leave the existing value untouched.
    show_keys = [key for key in to_save if key.startswith('show')]
    if show_keys:
        val = 0
        for key in show_keys:
            val += int(key[5:])
        current_user.sidebar_view = val
    if to_save.get("Show_detail_random"):
        current_user.sidebar_view += constants.DETAIL_RANDOM

    try:
        ub.session.commit()
        flash(_("Success! Profile Updated"), category="success")
        log.debug("Profile updated")
    except IntegrityError:
        ub.session.rollback()
        flash(_("Oops! An account already exists for this Email."), category="error")
        log.debug("Found an existing account for this Email")
    except OperationalError as e:
        ub.session.rollback()
        log.error("Database error: %s", e)
        flash(_("Oops! Database Error: %(error)s.", error=e), category="error")


@web.route("/me", methods=["GET", "POST"])
@user_login_required
def profile():
    languages = calibre_db.speaking_language()
    translations = get_available_locale()
    kobo_support = feature_support['kobo'] and config.config_kobo_sync
    if feature_support['oauth'] and config.config_login_type == 2:
        oauth_status = get_oauth_status()
        local_oauth_check = oauth_check
    else:
        oauth_status = None
        local_oauth_check = {}

    # The profile lives in the action bar's profile popover now: its edit
    # form is fetched from here (XHR → profile_edit.html fragment) and saved
    # back here (XHR POST → JSON). A plain visit (old links, OAuth link/unlink
    # redirects) lands on the books page with that popover open in edit mode.
    is_xhr = request.headers.get('X-Requested-With') == 'XMLHttpRequest'
    if request.method == "POST":
        old_locale = current_user.locale
        change_profile(kobo_support, local_oauth_check, oauth_status, translations, languages)
        if is_xhr:
            flashed = get_flashed_messages(with_categories=True)
            return jsonify(success=not any(cat == "error" for cat, _msg in flashed),
                           messages=[{"category": cat, "message": msg} for cat, msg in flashed],
                           name=current_user.name,
                           email=current_user.email or "",
                           reload=current_user.locale != old_locale)
    elif is_xhr:
        return render_title_template("profile_edit.html",
                                     translations=translations,
                                     languages=languages,
                                     content=current_user,
                                     kobo_support=kobo_support,
                                     kobo_token=bool(kobo_support and current_user.remote_auth_token.filter_by(token_type=1).first()),
                                     registered_oauth=local_oauth_check,
                                     oauth_status=oauth_status or [])
    return redirect(url_for('web.books', profile='edit'))


# ###################################Show single book ##################################################################


def mark_book_opened(book_id):
    """Records that the current user just opened a book (reader) or started
    playing it (audio player). Drives the "Recently Read" sort. Not tracked
    when read status lives in a Calibre custom column instead of app.db."""
    if not current_user.is_authenticated or config.config_read_column:
        return
    book_read = ub.session.query(ub.ReadBook).filter(
        ub.ReadBook.user_id == int(current_user.id),
        ub.ReadBook.book_id == book_id).first()
    if not book_read:
        book_read = ub.ReadBook(user_id=current_user.id, book_id=book_id)
    book_read.last_time_started_reading = datetime.now(timezone.utc)
    book_read.times_started_reading = (book_read.times_started_reading or 0) + 1
    ub.session.merge(book_read)
    ub.session_commit("Book {} last-opened timestamp updated".format(book_id))


@web.route("/ajax/opened/<int:book_id>", methods=['POST'])
@user_login_required
def book_opened(book_id):
    # Sent by the audio player when a book starts playing, so listening
    # counts the same as opening it in the reader.
    if not calibre_db.get_filtered_book(book_id):
        return "", 404
    mark_book_opened(book_id)
    return "", 204


@web.route("/read/<int:book_id>/<book_format>")
@login_required_if_no_ano
@viewer_required
def read_book(book_id, book_format):
    book = calibre_db.get_filtered_book(book_id)

    if not book:
        flash(_("Oops! Selected book is unavailable. File does not exist or is not accessible"),
              category="error")
        log.debug("Selected book is unavailable. File does not exist or is not accessible")
        return redirect(url_for("web.index"))

    # Audio has no standalone reader page — it plays in the app's floating
    # player. Old "read" links for audio formats open the book's popover and
    # start playback there instead of hitting the "unavailable" error below.
    if book_format.lower() in constants.EXTENSIONS_AUDIO:
        return redirect(url_for('web.books', book=book_id, listen=book_format.lower()))

    book.ordered_authors = calibre_db.order_authors([book], False)

    mark_book_opened(book_id)

    # check if book has a bookmark
    bookmark = None
    if current_user.is_authenticated:
        bookmark = ub.session.query(ub.Bookmark).filter(and_(ub.Bookmark.user_id == int(current_user.id),
                                                             ub.Bookmark.book_id == book_id,
                                                             ub.Bookmark.format == book_format.upper())).first()
    if book_format.lower() == "epub" or book_format.lower() == "kepub":
        log.debug("Start [k]epub reader for %d", book_id)
        return render_title_template('read.html', bookid=book_id, title=book.title, bookmark=bookmark,
                                     book_format=book_format)
    elif book_format.lower() == "pdf":
        log.debug("Start pdf reader for %d", book_id)
        return render_title_template('readpdf.html', pdffile=book_id, title=book.title)
    elif book_format.lower() == "txt":
        log.debug("Start txt reader for %d", book_id)
        return render_title_template('readtxt.html', txtfile=book_id, title=book.title)
    elif book_format.lower() in ["djvu", "djv"]:
        log.debug("Start djvu reader for %d", book_id)
        return render_title_template('readdjvu.html', djvufile=book_id, title=book.title,
                                     extension=book_format.lower())
    elif book_format.lower() in ("cbr", "cbt", "cbz"):
        all_name = str(book_id)
        title = book.title
        if len(book.series):
            title = title + " - " + book.series[0].name
            if book.series_index:
                title = title + " #" + '{0:.2f}'.format(book.series_index).rstrip('0').rstrip('.')
        log.debug("Start comic reader for %d", book_id)
        return render_title_template('readcbr.html', comicfile=all_name, title=title,
                                     extension=book_format.lower(), bookmark=bookmark)
    else:
        log.debug("Selected book is unavailable. File does not exist or is not accessible")
        flash(_("Oops! Selected book is unavailable. File does not exist or is not accessible"),
              category="error")
        return redirect(url_for("web.index"))


@web.route("/book/<int:book_id>")
@login_required_if_no_ano
def show_book(book_id):
    # Book details only exist as the in-app book popover now (see
    # static/js/book-popover.js), which requests this route via fetch with
    # X-Requested-With and gets back just the popover body. A regular page
    # load of this URL (old bookmarks, redirects after editing/uploading,
    # links in toasts) lands on the library instead, which reopens the
    # popover for this book from the ?book= param.
    if request.headers.get('X-Requested-With') != 'XMLHttpRequest':
        return redirect(url_for('web.books', book=book_id))
    entries = calibre_db.get_book_read_archived(book_id, config.config_read_column, allow_show_archived=True)
    if entries:
        read_book = entries[1]
        archived_book = entries[2]
        entry = entries[0]
        entry.read_status = read_book == ub.ReadBook.STATUS_FINISHED
        entry.is_archived = archived_book
        for lang_index in range(0, len(entry.languages)):
            entry.languages[lang_index].language_name = isoLanguages.get_language_name(get_locale(), entry.languages[
                lang_index].lang_code)
        cc = calibre_db.get_cc_columns(config, filter_config_custom_read=True)
        book_in_shelves = []
        shelves = ub.session.query(ub.BookShelf).filter(ub.BookShelf.book_id == book_id).all()
        for sh in shelves:
            book_in_shelves.append(sh.shelf)

        entry.tags = sort(entry.tags, key=lambda tag: tag.name)

        entry.ordered_authors = calibre_db.order_authors([entry])

        entry.email_share_list = check_send_to_ereader(entry)
        entry.reader_list = check_read_formats(entry)

        entry.reader_list_sizes = dict()
        for data in entry.data:
            if data.format.lower() in entry.reader_list:
                entry.reader_list_sizes[data.format.lower()] = data.uncompressed_size

        # The user's progress through the book: the furthest of its formats
        # (reading or listening), shown in the popover. None until started.
        entry.read_percent = None
        if not current_user.is_anonymous:
            best = (ub.session.query(func.max(ub.ReadingProgress.percent))
                    .filter(and_(ub.ReadingProgress.user_id == int(current_user.id),
                                 ub.ReadingProgress.book_id == book_id))
                    .scalar())
            if best:
                entry.read_percent = max(0, min(100, float(best)))

        entry.audio_entries = []
        for media_format in entry.data:
            if media_format.format.lower() in constants.EXTENSIONS_AUDIO:
                entry.audio_entries.append(media_format.format.lower())

        # Per-format listening state for the popover's Listen/Continue
        # button: saved position (seconds, stored as an audio bookmark) and
        # percent (the same ReadingProgress the ebook readers write, so
        # progress bars/filters/Continue Reading pick up audiobooks too).
        entry.audio_list = []
        if entry.audio_entries:
            bookmarks = {}
            progress = {}
            if not current_user.is_anonymous:
                for bm in ub.session.query(ub.Bookmark).filter(and_(ub.Bookmark.user_id == int(current_user.id),
                                                                    ub.Bookmark.book_id == book_id)).all():
                    bookmarks[(bm.format or '').lower()] = bm.bookmark_key
                for rp in ub.session.query(ub.ReadingProgress).filter(
                        and_(ub.ReadingProgress.user_id == int(current_user.id),
                             ub.ReadingProgress.book_id == book_id)).all():
                    progress[(rp.format or '').lower()] = rp.percent
            for media_format in entry.data:
                fmt = media_format.format.lower()
                if fmt not in entry.audio_entries:
                    continue
                try:
                    position = max(0.0, float(bookmarks.get(fmt) or 0))
                except ValueError:
                    position = 0.0
                entry.audio_list.append({
                    'format': fmt,
                    'src': url_for('web.serve_book', book_id=entry.id, book_format=fmt,
                                   anyname='{}.{}'.format(entry.id, fmt)),
                    'position': position,
                    'percent': progress.get(fmt, 0) or 0,
                })

        return render_title_template('detail.html',
                                     entry=entry,
                                     cc=cc,
                                     title=entry.title,
                                     books_shelfs=book_in_shelves,
                                     page="book")
    else:
        log.debug("Selected book is unavailable. File does not exist or is not accessible")
        flash(_("Oops! Selected book is unavailable. File does not exist or is not accessible"),
              category="error")
        return redirect(url_for("web.index"))
