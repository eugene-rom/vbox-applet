import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const TEXT_VBOXAPP = 'VirtualBox applet';
const TEXT_LOGID   = 'vbox-applet';
const ICON_SIZE    = 22;
const DEBUG        = false;

const SETTING_SORT = 'sort';

class VBoxAppletBtn extends PanelMenu.Button
{
    static {
        GObject.registerClass(this);
    }

    constructor( path, settings )
    {
        super( 0.0, TEXT_VBOXAPP );

        this._settings = settings;
        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._populateCancellable = null;
        this._markRunningCancellable = null;
        this._populated = false;
        this._menuitems = [];

        let gicon = Gio.icon_new_for_string( path + '/icons/vbox-symbolic.svg' );
        let icon = new St.Icon( { gicon: gicon, icon_size: ICON_SIZE } );
        this.add_child( icon );

        this._tmpItem = new PopupMenu.PopupMenuItem( '...' );
        this.menu.addMenuItem( this._tmpItem );

        this.menu.actor.connect( 'notify::visible', this._onVisibilityChanged.bind(this) );
        this.connect( 'destroy', this._cleanup.bind(this) );

        this._populateMenu();
    }

    _cleanup() {
        this._destroyed = true;

        this._cancellable?.cancel();
        this._cancellable = null;

        this._populateCancellable?.cancel();
        this._populateCancellable = null;

        this._markRunningCancellable?.cancel();
        this._markRunningCancellable = null;

        this._menuitems = [];
        this._settings = null;
    }

    _isCancelledError( err ) {
        return Boolean( err?.matches?.( Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED ) );
    }

    _execCommand( argv, cancellable = this._cancellable )
    {
        return new Promise( ( resolve, reject ) => {
            if ( cancellable?.is_cancelled() ) {
                reject( new Gio.IOErrorEnum( {
                    code: Gio.IOErrorEnum.CANCELLED,
                    message: 'Operation was cancelled',
                } ) );
                return;
            }

            let proc;
            try {
                this._log( 'Run \'' + argv.join( ' ' ) + '\'' );
                proc = Gio.Subprocess.new(
                    argv,
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
                );
            }
            catch ( err ) {
                reject( err );
                return;
            }

            proc.communicate_utf8_async( null, cancellable, ( p, res ) => {
                try {
                    let [, stdout, stderr] = p.communicate_utf8_finish( res );
                    if ( !p.get_successful() ) {
                        let msg = stderr?.trim() || `Command exited with status ${p.get_exit_status()}`;
                        reject( new Error( msg ) );
                        return;
                    }
                    resolve( stdout ?? '' );
                }
                catch ( err ) {
                    if ( this._isCancelledError( err ) ) {
                        p.force_exit();
                    }
                    reject( err );
                }
            } );
        } );
    }

    _spawnAsync( argv ) {
        try {
            this._log( 'Spawn \'' + argv.join( ' ' ) + '\'' );
            Gio.Subprocess.new( argv, Gio.SubprocessFlags.NONE );
        }
        catch ( err ) {
            this._log( err );
            Main.notifyError( TEXT_VBOXAPP, err.message );
        }
    }

    _startVbox() {
        this._spawnAsync( ['virtualbox'] );
    }

    async _startVM( name, id ) {
        try {
            if ( await this._isVMRunning( id ) ) {
                if ( !this._destroyed ) {
                    this._activateWindow( name );
                }
            }
            else if ( !this._destroyed ) {
                this._spawnAsync( ['vboxmanage', 'startvm', id] );
            }
        }
        catch ( err ) {
            if ( this._isCancelledError( err ) ) {
                return;
            }
            this._log( err );
            Main.notifyError( TEXT_VBOXAPP, err.message );
        }
    }

    _toggleSort( state ) {
        this._settings.set_boolean( SETTING_SORT, state );
        this._populateMenu();
    }

    _parseVMList( vms )
    {
        let res = [];
        if ( vms.length !== 0 )
        {
            let machines = vms.toString().split('\n');
            for ( let i = 0; i < machines.length; i++ )
            {
                let machine = machines[i];
                if ( machine === '' ) {
                    continue;
                }

                let info = machine.split('" {');
                let name = info[0].replace('"', '');
                let id = info[1].replace('}', '');

                this._log( 'Machine name: ' + name + ', ID: ' + id );

                res.push( { name:name, id:id } );
            }
        }
        return res;
    }

    async _populateMenu()
    {
        if ( this._destroyed ) {
            return;
        }

        this._populateCancellable?.cancel();
        let cancellable = new Gio.Cancellable();
        this._populateCancellable = cancellable;

        let sort = this._settings.get_boolean( SETTING_SORT );
        let argv = sort
            ? ['vboxmanage', 'list', '-s', 'vms']
            : ['vboxmanage', 'list', 'vms'];

        let vms;
        try {
            vms = await this._execCommand( argv, cancellable );
        }
        catch ( err ) {
            if ( !this._isCancelledError( err ) ) {
                this._log( err );
                Main.notifyError( TEXT_VBOXAPP, err.message );
            }
            return;
        }
        finally {
            if ( this._populateCancellable === cancellable ) {
                this._populateCancellable = null;
            }
        }

        if ( this._destroyed || cancellable.is_cancelled() ) {
            return;
        }

        this._menuitems = [];
        this.menu.removeAll();

        let machines = this._parseVMList( vms );

        if ( machines.length !== 0 )
        {
            for ( let i = 0; i < machines.length; i++ )
            {
                let name = machines[i].name;
                let id = machines[i].id;

                let menuitem = new PopupMenu.PopupMenuItem( name );
                menuitem._vmid = id;
                menuitem.connect( 'activate', () => this._startVM( name, id ) );
                this.menu.addMenuItem( menuitem );
                this._menuitems.push( menuitem );
            }
        }

        this.menu.addMenuItem( new PopupMenu.PopupSeparatorMenuItem() );

        let menuitemRefresh = new PopupMenu.PopupMenuItem( 'Refresh' );
        menuitemRefresh.connect( 'activate', () => this._populateMenu() );
        this.menu.addMenuItem( menuitemRefresh );

        let menuitemSort = new PopupMenu.PopupSwitchMenuItem( 'Sort', sort );
        menuitemSort.connect( 'toggled', ( _item, state ) => this._toggleSort( state ) );
        this.menu.addMenuItem( menuitemSort );

        let menuitemStartVBox = new PopupMenu.PopupMenuItem( 'VirtualBox...' );
        menuitemStartVBox.connect( 'activate', () => this._startVbox() );
        this.menu.addMenuItem( menuitemStartVBox );

        this._populated = true;

        this._onVisibilityChanged();
    }

    _log( text ) {
        if ( DEBUG ) {
            global.log( TEXT_LOGID, text );
        }
    }

    async _isVMRunning( id ) {
        let machines = await this._getRunningVMs();
        return this._searchInVMs( machines, id );
    }

    async _getRunningVMs( cancellable = this._cancellable )
    {
        let vms = await this._execCommand( ['vboxmanage', 'list', 'runningvms'], cancellable );
        return this._parseVMList( vms );
    }

    _onVisibilityChanged() {
        if ( !this._destroyed && this.menu.actor.visible && this._populated ) {
            this._markRunning();
        }
    }

    async _markRunning() {
        if ( this._destroyed ) {
            return;
        }

        this._markRunningCancellable?.cancel();
        let cancellable = new Gio.Cancellable();
        this._markRunningCancellable = cancellable;

        let machines;
        try {
            machines = await this._getRunningVMs( cancellable );
        }
        catch ( err ) {
            if ( !this._isCancelledError( err ) ) {
                this._log( err );
            }
            return;
        }
        finally {
            if ( this._markRunningCancellable === cancellable ) {
                this._markRunningCancellable = null;
            }
        }

        if ( this._destroyed || cancellable.is_cancelled() ) {
            return;
        }

        for ( let i = 0; i < this._menuitems.length; i++ ) {
            let running = this._searchInVMs( machines, this._menuitems[i]._vmid );
            this._menuitems[i].setOrnament( running ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE );
        }
    }

    _searchInVMs( machines, id ) {
        for ( let i = 0; i < machines.length; i++ ) {
            if ( machines[i].id === id ) {
                return true;
            }
        }
        return false;
    }

    _activateWindow( name )
    {
        let a = global.get_window_actors();
        for ( let i = 0; i < a.length; i++ )
        {
            let mw = a[i].metaWindow;
            let title = mw.get_title();

            if ( title && title.startsWith( name ) && title.toLowerCase().includes('virtualbox') ) {
                this._log( 'activate window: ' + title );
                mw.activate( global.get_current_time() );
            }
        }
    }
}

export default class VBoxApplet extends Extension
{
    enable() {
        this._vboxapplet = new VBoxAppletBtn( this.path, this.getSettings() );
        Main.panel.addToStatusArea( TEXT_VBOXAPP, this._vboxapplet );
    }

    disable() {
        this._vboxapplet.destroy();
        this._vboxapplet = null;
    }
}
