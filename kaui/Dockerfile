# Kaui (Kill Bill's admin console) as the ONLY INSA admin: INSA look, plus an "INSA" menu with the Birtu Bill pages
# (developer key requests, products, VAT invoices, bank transfers, audit log, ...) shown inside Kaui. Staff sign in
# once, to Kaui. Kill Bill and Kaui's own code are unchanged. Build context: the repository root.
FROM killbill/kaui:3.0.23
ARG APP=/var/lib/tomcat/webapps/ROOT/WEB-INF
USER root
# Views and controllers in the host app win over the Kaui engine's own.
COPY kaui/views/ ${APP}/app/views/
COPY kaui/controllers/ ${APP}/app/controllers/
COPY kaui/config/routes.rb ${APP}/config/routes.rb
# Two sites from this one image (KAUI_MODE=admin | teams), each with its own sign-in cookie.
COPY kaui/config/initializers/ ${APP}/config/initializers/
COPY kaui/stylesheets/ ${APP}/app/assets/stylesheets/
COPY kaui/images/ ${APP}/app/assets/images/
# manifest.js also contains the missing "link application.css" line (replaces scripts/fix-kaui.sh).
COPY kaui/config/manifest.js ${APP}/app/assets/config/manifest.js
# The INSA screens (the former /portal/ admin) are served as plain files at /insa-static/.
COPY portal/index.html portal/app.js portal/app.css /var/lib/tomcat/webapps/ROOT/insa-static/
COPY portal/assets/ /var/lib/tomcat/webapps/ROOT/insa-static/assets/
# The product team screens ("My product" menu) are served at /team-static/.
COPY team/index.html team/team.js team/team.css team/landing.html /var/lib/tomcat/webapps/ROOT/team-static/
# "My apps" and "Developer tools" (the former /dev/ product portal) at /team-static/portal/.
COPY team/portal/ /var/lib/tomcat/webapps/ROOT/team-static/portal/
COPY docs/ /var/lib/tomcat/webapps/ROOT/docs-static/
RUN rm -rf ${APP}/tmp/cache && chown -R tomcat:tomcat ${APP}/app ${APP}/config/routes.rb ${APP}/config/initializers /var/lib/tomcat/webapps/ROOT/insa-static /var/lib/tomcat/webapps/ROOT/team-static /var/lib/tomcat/webapps/ROOT/docs-static
USER tomcat
